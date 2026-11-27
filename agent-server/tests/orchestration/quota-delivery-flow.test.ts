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
afterEach(async () => { await flushQuotaAdmission(); disposeQuotaAdmission(); resetThrottle(); _resetOrchestrationRuntime(); });

test('real admission queues all autonomous report origins at 80%, leaves active tools alone, and merges recovery', async () => {
  const f = await fixture(); let providerCalls = 0; let injections = 0;
  const runner = new AgentRunner({ execute: async () => { providerCalls++; }, tryInject: async () => { injections++; return true; } });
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
  await deliverToSession({ channel: f.channel, text: 'monitor: output', origin: 'monitor', deliveryId: `${f.sessionId}:monitor`, adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injections, 0, 'a source retry after consumption cannot reinsert a completed deferred event');
});

test('human passes the soft gate; confirmed exhaustion persists it unsent without automatic retry', async () => {
  const f = await fixture(); let injected = 0;
  const runner = new AgentRunner({ tryInject: async () => { injected++; return true; } });
  await deliverToSession({ channel: f.channel, text: 'human soft', origin: 'web-user', adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 1);
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await deliverToSession({ channel: f.channel, text: 'human hard', origin: 'web-user', adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 1);
  assert.ok((await pendingInjectionRepo.listBySession(f.sessionId)).some(row => row.text === 'human hard' && row.unsentAt));
  assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), false, 'hard-blocked human text is not automatic backlog');
});

test('autoResume false retains backlog across recovery without starting a model turn', async () => {
  const f = await fixture(); const runner = new AgentRunner({ tryInject: async () => true });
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
  const f = await fixture(); const runner = new AgentRunner({ tryInject: async () => { throw new Error('must not inject'); } });
  const opts = { channel: f.channel, text: 'stable report', origin: 'monitor' as const, deliveryId: `rebound:${f.sessionId}`, adapter: f.adapter, route: (ctx: any) => runner.route(ctx) };
  await deliverToSession(opts);
  const batch = await deferredDeliveries.claim({ sessionId: f.sessionId, channel: f.channel, backend: 'claude', backendSessionId: 'backend-original' });
  const receipt = deferredDeliveries.receipt(batch!); receipt.onEvent({ type: 'input_consumed', backendSessionId: 'backend-original' });
  await receipt.complete({ rateLimited: false });
  const replacement = `${f.sessionId}-new`;
  await sessionStore.registerSession({ sessionId: replacement, channel: f.channel, backend: 'claude', kind: 'local', selection: CLAUDE_SELECTION });
  await setSessionAsync(f.channel, replacement);
  observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  await deliverToSession(opts);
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


test('a CLI threshold warning arriving before usage collection blocks new automatic injection', async () => {
  const f = await fixture(); observeQuotaUsage([usage(0.1)]); await flushQuotaAdmission();
  await initRateLimitThrottle(f.adapter, { save: async () => {}, load: async () => null as never });
  await handleRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: Date.now() / 1000 + 300 }, { provider: 'anthropic', displayName: 'Claude', mode: 'subscription' });
  let injected = 0;
  const runner = new AgentRunner({ tryInject: async () => { injected++; return true; } });
  await deliverToSession({ channel: f.channel, text: 'warning-held report', origin: 'monitor', deliveryId: f.sessionId, adapter: f.adapter, route: ctx => runner.route(ctx) });
  assert.equal(injected, 0); assert.equal(await deferredDeliveries.hasWaiting(f.sessionId), true);
});
