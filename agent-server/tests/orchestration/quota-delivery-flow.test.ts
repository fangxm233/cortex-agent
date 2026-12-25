import { beforeAll, beforeEach, afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { seedSelections, CLAUDE_SELECTION } from './selection-fixture.js';
import { updateSettings } from '../../src/core/settings.js';
import { AgentRunner } from '../../src/orchestration/agent-runner.js';
import { deliverToSession } from '../../src/orchestration/session-gateway.js';
import { dispatchDeferredDeliveries } from '../../src/orchestration/deferred-dispatcher.js';
import { deferredDeliveries } from '../../src/orchestration/deferred-delivery.js';
import { initQuotaAdmission, disposeQuotaAdmission, observeQuotaUsage, recordQuotaRejection, flushQuotaAdmission } from '../../src/domain/costs/quota-admission.js';
import { sessionStore } from '../../src/store/session-registry-repo.js';
import { setSessionAsync } from '../../src/domain/sessions/session.js';
import { initRateLimitThrottle, handleRateLimitEvent, _testReset as resetThrottle } from '../../src/domain/costs/rate-limit-throttle.js';
import { pendingInjectionRepo } from '../../src/store/pending-injection-repo.js';
import { MockAdapter } from '../../src/platform/testing.js';
import { type ProviderUsage } from '../../src/domain/costs/usage-store.js';
import { setOrchestrationRuntime, _resetOrchestrationRuntime } from '../../src/orchestration/runtime.js';
import { runRegistry } from '../../src/core/run-registry.js';
import { conversationHistory } from '../../src/store/conversation-history-repo.js';
import { _test as injectionLedger } from '../../src/orchestration/mid-turn-inject.js';
import { holdNewTurns, releaseNewTurnHold } from '../../src/domain/system/rebuild-hold.js';

let serial = 0;
function usage(utilization: number): ProviderUsage {
  return { provider: 'anthropic', billing: 'subscription', route: 'subscription', displayName: 'Claude', modes: ['subscription'],
    observedAt: Date.now(), freshness: 'live', windows: [{ type: 'five_hour', utilization, resetsAt: Date.now() / 1000 + 300 }] };
}
async function fixture() {
  const sessionId = `quota-flow-${++serial}`; const channel = `web:${sessionId}`;
  await sessionStore.registerSession({ sessionId, channel, backend: 'claude', kind: 'local', selection: CLAUDE_SELECTION, backendSessionId: 'backend-original' });
  await setSessionAsync(channel, sessionId);
  const adapter = new MockAdapter(); setOrchestrationRuntime({ adapter });
  return { sessionId, channel, adapter };
}
beforeAll(seedSelections);
beforeEach(async () => {
  await updateSettings({ accountFailover: false, autoResume: true,
    providerRateLimits: { anthropic: { enabled: true, accounts: { subscription: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8 }] } } } } });
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [usage(0.85)] });
});
afterEach(async () => {
  await flushQuotaAdmission(); disposeQuotaAdmission(); resetThrottle(); _resetOrchestrationRuntime();
  for (const key of liveKeys.splice(0)) runRegistry.remove(key);
  injectionLedger.reset(); releaseNewTurnHold();
});

const liveKeys: string[] = [];
function liveRun(f: Awaited<ReturnType<typeof fixture>>, accepted = true) {
  const calls: Array<{ text: string; id: string }> = []; const observers = new Set<any>();
  const key = `live:${f.sessionId}`; liveKeys.push(key);
  const run = {
    status: 'running', transcriptRecorded: true, backgroundRendered: false,
    steer: async (message: any, id: string) => {
      calls.push({ text: message.text, id });
      return accepted ? 'folded' : 'refused';
    },
    subscribe: (observer: any) => { observers.add(observer); return () => observers.delete(observer); },
  };
  runRegistry.register({ channel: f.channel, executionId: null, registryKey: key, kind: 'local',
    backend: 'claude', trackSessionId: f.sessionId, kill: () => true, run: run as any, quotaPurpose: 'automatic' });
  return { calls, close: () => runRegistry.remove(key), ack: async () => {
    for (const observer of [...observers]) await observer.onEvent({
      type: 'injection_delivered', injectionId: calls.at(-1)!.id, foldedIntoTurn: true,
    });
  } };
}

test('idle automatic reports remain held at 80%, merge recovery, and dedupe a source retry before injection', async () => {
  const f = await fixture(); let providerCalls = 0; let injections = 0; let live = false;
  const runner = new AgentRunner({ execute: async () => { providerCalls++; }, tryInject: async () => { if (!live) return false; injections++; return true; } });
  for (const origin of ['monitor', 'external-signal', 'worker-result', 'resume'] as const) {
    await deliverToSession({ channel: f.channel, text: `${origin}: output`, origin, deliveryId: `${f.sessionId}:${origin}`, adapter: f.adapter,
      route: ctx => runner.route(ctx) });
  }
  assert.equal(providerCalls, 0); assert.equal(injections, 0);
  observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  const routed: any[] = [];
  await dispatchDeferredDeliveries(f.adapter, { route: async ctx => { routed.push(ctx); } });
  const ctx = routed.find(ctx => ctx.channel === f.channel);
  assert.ok(ctx); assert.equal(ctx.deferredBatch.items.length, 4);
  for (const origin of ['monitor', 'external-signal', 'worker-result', 'resume']) assert.match(ctx.agentMessage, new RegExp(`${origin}: output`));
  assert.equal(ctx.deferredBatch.target.backendSessionId, 'backend-original');
  const receipt = deferredDeliveries.receipt(ctx.deferredBatch);
  receipt.onEvent({ type: 'input_consumed', backendSessionId: 'backend-original' });
  await receipt.complete({ rateLimited: false });
  live = true;
  await deliverToSession({ channel: f.channel, text: 'monitor: output', origin: 'monitor', deliveryId: `${f.sessionId}:monitor`, adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injections, 0, 'a source retry after consumption cannot reinsert a completed deferred event');
});

test('human input passes soft and hard gates: injected into a live run, else it opens a turn rather than waiting unsent', async () => {
  const f = await fixture(); let injected = 0; let live = true; let executed = 0;
  const queued: Array<() => Promise<void>> = [];
  const runner = new AgentRunner({
    tryInject: async () => { if (!live) return false; injected++; return true; }, track: () => {},
    enqueue: (_ch, fn) => { queued.push(fn); return true; }, execute: async () => { executed++; },
  });
  await deliverToSession({ channel: f.channel, text: 'human soft', origin: 'web-user', adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 1);
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await deliverToSession({ channel: f.channel, text: 'human hard', origin: 'web-user', adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 2);
  live = false;
  await deliverToSession({ channel: f.channel, text: 'human hard idle', origin: 'web-user', adapter: f.adapter, route: ctx => runner.route(ctx) });
  await queued[0]();
  assert.equal(executed, 1);
  assert.equal((await pendingInjectionRepo.listBySession(f.sessionId)).some(row => row.unsentAt), false);
  assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), false, 'human text is never automatic backlog');
});

test('autoResume false retains backlog across recovery without starting a model turn', async () => {
  const f = await fixture(); const runner = new AgentRunner({ tryInject: async () => false });
  await deliverToSession({ channel: f.channel, text: 'queued report', origin: 'monitor', deliveryId: f.sessionId, adapter: f.adapter, route: ctx => runner.route(ctx) });
  await updateSettings({ autoResume: false }); observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  let routed = 0;
  await dispatchDeferredDeliveries(f.adapter, { route: async () => { routed++; } });
  assert.equal(routed, 0); assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), true);
});

test('automatic input accepted before a hard latch remains durable and is rechecked before queued execution', async () => {
  const f = await fixture(); observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  const queued: Array<() => Promise<void>> = []; let providerCalls = 0;
  const runner = new AgentRunner({ tryInject: async () => false, track: () => {},
    enqueue: (_ch, fn) => { queued.push(fn); return true; }, execute: async () => { providerCalls++; },
  });
  await deliverToSession({ channel: f.channel, text: 'accepted report', origin: 'worker-result', deliveryId: f.sessionId,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal((await deferredDeliveries.repo.pendingTargets()).some(t => t.sessionId === f.sessionId), true);
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'seven_day' }, { provider: 'anthropic', mode: 'subscription' });
  await queued[0](); assert.equal(providerCalls, 0);
  const batch = (await deferredDeliveries.repo.listBatches()).find(b => b.target.sessionId === f.sessionId)!;
  assert.equal(batch.state, 'pending'); assert.equal(batch.consumed, false); assert.equal(batch.items[0].text, 'accepted report');
});

test('an unavailable adapter preserves a report against its original existing target', async () => {
  const f = await fixture(); _resetOrchestrationRuntime();
  await deliverToSession({ channel: f.channel, text: 'offline result', origin: 'agent-result', deliveryId: f.sessionId });
  assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), true);
});


test('an acknowledged source retry cannot follow a rebound channel into a different tracking session', async () => {
  const f = await fixture(); let live = false; let injected = 0;
  const runner = new AgentRunner({ tryInject: async () => { if (!live) return false; injected++; return true; } });
  const opts = { channel: f.channel, text: 'stable report', origin: 'monitor' as const, deliveryId: `rebound:${f.sessionId}`, adapter: f.adapter, route: (ctx: any) => runner.route(ctx) };
  await deliverToSession(opts);
  const batch = await deferredDeliveries.claim({ sessionId: f.sessionId, channel: f.channel, backend: 'claude', backendSessionId: 'backend-original' });
  const receipt = deferredDeliveries.receipt(batch!); receipt.onEvent({ type: 'input_consumed', backendSessionId: 'backend-original' });
  await receipt.complete({ rateLimited: false });
  const replacement = `${f.sessionId}-new`;
  await sessionStore.registerSession({ sessionId: replacement, channel: f.channel, backend: 'claude', kind: 'local', selection: CLAUDE_SELECTION });
  await setSessionAsync(f.channel, replacement);
  observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission(); live = true;
  await deliverToSession(opts);
  assert.equal(injected, 0, 'a retained source cannot be injected into the replacement session');
  assert.equal(await deferredDeliveries.hasWaiting(replacement), false);
});

test('an exception after claim but before opening the turn returns the proven-unsent batch to pending', async () => {
  const f = await fixture(); observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  const queued: Array<() => Promise<void>> = []; let checks = 0;
  const runner = new AgentRunner({ tryInject: async () => false, track: () => {},
    admit: async () => { if (++checks > 1) throw new Error('lookup failed'); return false; },
    enqueue: (_channel, fn) => { queued.push(fn); return true; }, execute: async () => { throw new Error('must not execute'); },
  });
  await deliverToSession({ channel: f.channel, text: 'saved report', origin: 'monitor', deliveryId: `claim-error:${f.sessionId}`, adapter: f.adapter, route: ctx => runner.route(ctx) });
  await assert.rejects(queued[0](), /lookup failed/);
  const batch = (await deferredDeliveries.repo.listBatches()).find(b => b.target.sessionId === f.sessionId)!;
  assert.equal(batch.state, 'pending'); assert.equal(batch.consumed, false);
});


test('a CLI threshold warning does not block an accepted live injection', async () => {
  const f = await fixture(); observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  await initRateLimitThrottle(f.adapter, { save: async () => {}, load: async () => null as never });
  await handleRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: Date.now() / 1000 + 300 }, { provider: 'anthropic', displayName: 'Claude', mode: 'subscription' });
  let injected = 0;
  const runner = new AgentRunner({ tryInject: async () => { injected++; return true; } });
  await deliverToSession({ channel: f.channel, text: 'warning-held report', origin: 'monitor', deliveryId: f.sessionId, adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 1); assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), false);
});


for (const origin of ['monitor', 'team-lead', 'worker-result', 'worker-question', 'agent-result', 'external-signal'] as const) {
  test(`a live ${origin} report crosses the soft threshold via the real injection ledger without a new turn`, async () => {
    const f = await fixture(); const live = liveRun(f); let opened = 0;
    const runner = new AgentRunner({ execute: async () => { opened++; } });
    await deliverToSession({ channel: f.channel, text: `${origin}: ready`, origin, deliveryId: `${f.sessionId}:live`,
      adapter: f.adapter, route: ctx => runner.route(ctx) });
    await live.ack();
    assert.equal(live.calls.length, 1); assert.equal(live.calls[0].text, `${origin}: ready`);
    assert.equal(opened, 0); assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), false);
    assert.deepEqual(await pendingInjectionRepo.listBySession(f.sessionId), []);
    const events = (await conversationHistory.getHistory(f.sessionId))?.events ?? [];
    assert.equal(events.filter(event => event.systemOrigin === origin && event.type === 'user').length, 1);
    assert.equal(events.filter(event => event.noticeAction?.kind === 'quota-paused').length, 0);
  });
}

test('a person\'s message injected into an automatic turn makes it a person\'s turn; a report does not', async () => {
  const f = await fixture(); const live = liveRun(f);
  const runner = new AgentRunner({ execute: async () => {} });
  await deliverToSession({ channel: f.channel, text: 'monitor: ready', origin: 'monitor', deliveryId: `${f.sessionId}:m`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  await live.ack();
  assert.equal(runRegistry.getById(`live:${f.sessionId}`)?.quotaPurpose, 'automatic');
  await deliverToSession({ channel: f.channel, text: 'stop and look at this', origin: 'web-user', adapter: f.adapter,
    route: ctx => runner.route(ctx) });
  await live.ack();
  assert.equal(live.calls.length, 2);
  assert.equal(runRegistry.getById(`live:${f.sessionId}`)?.quotaPurpose, 'human');
});

test('an older durable backlog does not block a fresh report to the active turn', async () => {
  const f = await fixture(); const idle = new AgentRunner({ tryInject: async () => false });
  await deliverToSession({ channel: f.channel, text: 'old report', origin: 'monitor', deliveryId: `${f.sessionId}:old`,
    adapter: f.adapter, route: ctx => idle.route(ctx) });
  const live = liveRun(f); const runner = new AgentRunner();
  await deliverToSession({ channel: f.channel, text: 'new report', origin: 'worker-result', deliveryId: `${f.sessionId}:new`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  await live.ack();
  assert.equal(live.calls.length, 1); assert.equal(live.calls[0].text, 'new report');
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:old`), true);
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:new`), false);
});

test('a real live report survives a hard latch but an ended run cannot start a new turn', async () => {
  const f = await fixture(); const live = liveRun(f); let opened = 0;
  const runner = new AgentRunner({ execute: async () => { opened++; } });
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await deliverToSession({ channel: f.channel, text: 'active report', origin: 'monitor', deliveryId: `${f.sessionId}:active`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  await live.ack(); live.close();
  await deliverToSession({ channel: f.channel, text: 'after end', origin: 'monitor', deliveryId: `${f.sessionId}:ended`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(live.calls.length, 1); assert.equal(opened, 0);
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:active`), false);
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:ended`), true);
});

test('a backend refusing injection retains the report without opening a replacement turn', async () => {
  const f = await fixture(); const live = liveRun(f, false); let opened = 0;
  const runner = new AgentRunner({ execute: async () => { opened++; } });
  await deliverToSession({ channel: f.channel, text: 'refused report', origin: 'monitor', deliveryId: `${f.sessionId}:refused`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(live.calls.length, 1); assert.equal(opened, 0);
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:refused`), true);
  assert.deepEqual(await pendingInjectionRepo.listBySession(f.sessionId), []);
});

test('a supervisor hold still retains a live report before any injection attempt', async () => {
  const f = await fixture(); const live = liveRun(f); const runner = new AgentRunner();
  holdNewTurns({ phase: 'restart' });
  await deliverToSession({ channel: f.channel, text: 'held report', origin: 'monitor', deliveryId: `${f.sessionId}:held`,
    adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(live.calls.length, 0);
  assert.equal(await deferredDeliveries.repo.hasItem(`delivery:${f.sessionId}:held`), true);
});

test('scheduled and quota resume controls do not inject even when their session has a live run', async () => {
  const f = await fixture(); const live = liveRun(f); const runner = new AgentRunner();
  for (const origin of ['scheduled', 'resume'] as const) {
    await deliverToSession({ channel: f.channel, text: `${origin} control`, origin, deliveryId: `${f.sessionId}:${origin}`,
      adapter: f.adapter, route: ctx => runner.route(ctx) });
  }
  assert.equal(live.calls.length, 0);
  assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), true);
});

test('stale readings cannot replay queued reports, while live delivery and real recovery still work', async () => {
  const f = await fixture(); const accepted: string[] = []; let live = false;
  const runner = new AgentRunner({ execute: async () => {}, tryInject: async ctx => { if (!live) return false; accepted.push(ctx.agentMessage); return true; } });
  await deliverToSession({ channel: f.channel, text: 'old report', origin: 'monitor', deliveryId: `stale:${f.sessionId}`, adapter: f.adapter, route: ctx => runner.route(ctx) });
  observeQuotaUsage([{ ...usage(0.1), freshness: 'stale' }]); await flushQuotaAdmission();
  const routed: string[] = [];
  await dispatchDeferredDeliveries(f.adapter, { route: async ctx => { routed.push(ctx.channel); }, delay: async () => {} });
  assert.equal(routed.includes(f.channel), false); assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), true);
  live = true;
  await deliverToSession({ channel: f.channel, text: 'new live report', origin: 'worker-result', deliveryId: `live-stale:${f.sessionId}`, adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.deepEqual(accepted, ['new live report']);
  observeQuotaUsage([{ ...usage(0.1), observedAt: Date.now() + 1 }]); await flushQuotaAdmission();
  await dispatchDeferredDeliveries(f.adapter, { route: async ctx => { routed.push(ctx.channel); }, delay: async () => {} });
  assert.equal(routed.filter(ch => ch === f.channel).length, 1);
});
