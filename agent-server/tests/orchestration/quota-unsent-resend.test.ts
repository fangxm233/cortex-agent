// A person's message the quota gate holds on a chat platform: they are told in the thread, the
// message is marked queued, and it is sent again exactly once when the quota allows.
import { afterEach, beforeAll, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { seedSelections, CLAUDE_SELECTION } from './selection-fixture.js';
import { updateSettings } from '../../src/core/settings.js';
import { setLocale } from '../../src/core/i18n.js';
import { AgentRunner } from '../../src/orchestration/agent-runner.js';
import { initQuotaAdmission, disposeQuotaAdmission, recordQuotaRejection, flushQuotaAdmission } from '../../src/domain/costs/quota-admission.js';
import { _testReset as resetThrottle } from '../../src/domain/costs/rate-limit-throttle.js';
import { sessionStore } from '../../src/store/session-registry-repo.js';
import { setSessionAsync } from '../../src/domain/sessions/session.js';
import { pendingInjectionRepo } from '../../src/store/pending-injection-repo.js';
import { MockAdapter } from '../../src/platform/testing.js';
import { setOrchestrationRuntime, _resetOrchestrationRuntime } from '../../src/orchestration/runtime.js';
import {
  notifyPlatformHold, platformHoldText, _resetPlatformHoldNoticesForTests,
} from '../../src/orchestration/quota-delivery-notices.js';
import {
  dropSessionAutoResend, hasAutoResendable, resendHeldHumanInput, sendSessionUnsentNow,
} from '../../src/orchestration/quota-unsent-resend.js';
import { sendHeldNow } from '../../src/orchestration/quota-held.js';
import type { AgentRunnerCtx } from '../../src/orchestration/agent-runner-ctx.js';
import type { IncomingMessage } from '../../src/platform/index.js';

let serial = 0;
async function fixture(prefix = 'slack') {
  const sessionId = `unsent-resend-${++serial}`;
  const channel = `${prefix}:C-${sessionId}`;
  await sessionStore.registerSession({ sessionId, channel, backend: 'claude', kind: 'local', selection: CLAUDE_SELECTION, backendSessionId: 'backend-1' });
  await setSessionAsync(channel, sessionId);
  const adapter = new MockAdapter(); setOrchestrationRuntime({ adapter });
  return { sessionId, channel, adapter };
}

function platformCtx(f: Awaited<ReturnType<typeof fixture>>, messageId: string, text: string): AgentRunnerCtx {
  const message = {
    ref: { conduit: f.channel, messageId, threadId: 'thread-1' }, text, senderId: 'U-person',
    isBot: false, kind: 'user', raw: { source: 'slack' },
  } as IncomingMessage;
  return { message, channel: f.channel, adapter: f.adapter as never, threadAnchorId: 'thread-1', hasFiles: false, userMessage: text, agentMessage: text };
}

const hardPause = { kind: 'hard' as const, provider: 'anthropic', route: 'subscription', windows: [{ type: 'five_hour', resetsAt: 1_900_000_000 }] };

beforeAll(seedSelections);
beforeEach(async () => {
  setLocale('en');
  _resetPlatformHoldNoticesForTests();
  await updateSettings({ accountFailover: false, autoResume: true });
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] });
});
afterEach(async () => {
  await flushQuotaAdmission(); disposeQuotaAdmission(); resetThrottle(); _resetOrchestrationRuntime();
  for (const record of await pendingInjectionRepo.listAll()) await pendingInjectionRepo.remove(record.id);
});

test('the hold notice names the reset time, is localized, and says when auto-resume is off', () => {
  assert.match(platformHoldText(hardPause, true), /sent automatically when the quota resets \(around .+\)/);
  assert.match(platformHoldText({ ...hardPause, windows: [{ type: 'five_hour', resetsAt: null }] }, true), /once the quota recovers/);
  assert.match(platformHoldText(hardPause, false), /Auto-resume is off/);
  setLocale('zh');
  assert.match(platformHoldText(hardPause, true), /额度重置后（约 .+）会自动发送/);
});

test('a held platform message is marked queued and told once per pause, in its thread; web is left to its own row', async () => {
  const adapter = new MockAdapter();
  const message = { conduit: 'slack:C1', messageId: 'm1' };
  await notifyPlatformHold({ adapter: adapter as never, channel: 'slack:C1', sessionId: 's1', message, threadAnchorId: 't1', pause: hardPause });
  await notifyPlatformHold({ adapter: adapter as never, channel: 'slack:C1', sessionId: 's1', message: { ...message, messageId: 'm2' }, threadAnchorId: 't1', pause: hardPause });
  assert.equal(adapter.marksQueued.length, 2, 'every held message is marked');
  assert.equal(adapter.posted.length, 1, 'one notice for the pause');
  assert.equal(adapter.posted[0]!.threadId, 't1');
  assert.match(String(adapter.posted[0]!.content.text), /held/);
  await notifyPlatformHold({ adapter: adapter as never, channel: 'web:s2', sessionId: 's2', message, threadAnchorId: null, pause: hardPause });
  assert.equal(adapter.posted.length, 1); assert.equal(adapter.marksQueued.length, 2);
});

test('a hard-latched Slack message is told, kept, and re-sent exactly once when the quota allows', async () => {
  const f = await fixture();
  const opened: AgentRunnerCtx[] = [];
  const runner = new AgentRunner({ tryInject: async () => false, execute: async (ctx) => { opened.push(ctx); } });
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });

  await runner.route(platformCtx(f, '1700000000.000100', 'please run the report'));
  assert.equal(opened.length, 0, 'no turn opened under the hard latch');
  const [held] = await pendingInjectionRepo.listBySession(f.sessionId);
  assert.ok(held?.unsentAt); assert.equal(held.senderId, 'U-person'); assert.equal(held.threadAnchorId, 'thread-1');
  assert.equal(f.adapter.posted.filter(p => /held/.test(String(p.content.text))).length, 1, 'the person was told on Slack');
  assert.deepEqual(f.adapter.marksQueued.map(m => m.ref.messageId), ['1700000000.000100']);
  assert.equal(await hasAutoResendable(), true);

  const routed: AgentRunnerCtx[] = [];
  const route = async (ctx: AgentRunnerCtx) => { routed.push(ctx); };
  assert.equal((await resendHeldHumanInput(f.adapter as never, { route })).size, 0, 'still latched: nothing is sent');
  assert.equal(routed.length, 0);

  // The latch lifts.
  disposeQuotaAdmission();
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] });
  const [first, second] = await Promise.all([
    resendHeldHumanInput(f.adapter as never, { route }), resendHeldHumanInput(f.adapter as never, { route }),
  ]);
  assert.equal(first.size + second.size, 1, 'two concurrent passes send it once');
  assert.equal(routed.length, 1);
  const ctx = routed[0]!;
  assert.equal(ctx.message.ref.messageId, '1700000000.000100', 'the same message, so its ledger turn and edits line up');
  assert.equal(ctx.message.senderId, 'U-person'); assert.equal(ctx.threadAnchorId, 'thread-1');
  assert.equal(ctx.userMessage, 'please run the report');
  assert.deepEqual(await pendingInjectionRepo.listBySession(f.sessionId), []);
  assert.deepEqual(f.adapter.marksUnqueued.map(m => m.ref.messageId), ['1700000000.000100']);
  assert.equal((await resendHeldHumanInput(f.adapter as never, { route })).size, 0, 'nothing left to send');
});

test('auto-resume off keeps the message for "send now", which sends it', async () => {
  const f = await fixture();
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await new AgentRunner({ tryInject: async () => false }).route(platformCtx(f, 'm-off', 'later please'));
  await updateSettings({ autoResume: false });
  disposeQuotaAdmission();
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] });
  const routed: AgentRunnerCtx[] = [];
  const route = async (ctx: AgentRunnerCtx) => { routed.push(ctx); };
  assert.equal(await hasAutoResendable(), false);
  assert.equal((await resendHeldHumanInput(f.adapter as never, { route })).size, 0);
  assert.equal(await sendSessionUnsentNow(f.sessionId, f.adapter as never, { route }), 1);
  assert.equal(routed[0]!.message.ref.messageId, 'm-off');
});

test('"send now" on the held-work panel covers a session with only unsent human input', async () => {
  const f = await fixture();
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await new AgentRunner({ tryInject: async () => false }).route(platformCtx(f, 'm-now', 'now please'));
  // Under the latch the re-send is held again, under the same id: still exactly one record.
  assert.equal(await sendHeldNow(f.sessionId), 'started');
  await new Promise(resolve => setTimeout(resolve, 50));
  const records = await pendingInjectionRepo.listBySession(f.sessionId);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.messageId, 'm-now');
});

test('discarding a session\'s held work drops its platform messages instead of sending them later', async () => {
  const f = await fixture();
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await new AgentRunner({ tryInject: async () => false }).route(platformCtx(f, 'm-drop', 'never mind'));
  assert.equal(await dropSessionAutoResend(f.sessionId, f.adapter as never), 1);
  assert.equal(await hasAutoResendable(), false);
  assert.deepEqual(f.adapter.marksUnqueued.map(m => m.ref.messageId), ['m-drop']);
});

test('a web conversation\'s held message is never re-sent on its own', async () => {
  const f = await fixture('web');
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, { provider: 'anthropic', mode: 'subscription' });
  await new AgentRunner({ tryInject: async () => false }).route(platformCtx(f, 'web_1', 'web text'));
  assert.equal(f.adapter.posted.length, 0, 'the web chat shows its own unsent row');
  disposeQuotaAdmission();
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] });
  const routed: AgentRunnerCtx[] = [];
  await resendHeldHumanInput(f.adapter as never, { route: async (ctx) => { routed.push(ctx); } });
  assert.equal(routed.length, 0);
  assert.equal((await pendingInjectionRepo.listBySession(f.sessionId)).length, 1);
});
