import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { isInjectableMessage } from '../../src/orchestration/mid-turn-inject.js';
import { SYNTHETIC_CALLBACK_SENDER } from '../../src/platform/types.js';
import {
  WEB_UI_SENDER, buildDeliveryMessage, deliverToSession,
} from '../../src/orchestration/session-gateway.js';
import {
  setOrchestrationRuntime, _resetOrchestrationRuntime,
} from '../../src/orchestration/runtime.js';

afterEach(() => { _resetOrchestrationRuntime(); });

test('a backgrounded agent result keeps a web sender id so it can still fold into a live turn', () => {
  // isInjectableMessage refuses SYNTHETIC_CALLBACK_SENDER; tagging this origin synthetic would
  // push a finished background run behind the queue instead of into the running turn.
  const m = buildDeliveryMessage({ channel: 'C1', text: 'done', origin: 'agent-result' });
  assert.notEqual(m.senderId, SYNTHETIC_CALLBACK_SENDER);
  assert.equal(m.senderId, WEB_UI_SENDER);
});

test('team origins use the web sender so they can fold into a live turn, and keep their own tag', () => {
  for (const origin of ['team-lead', 'worker-result', 'worker-question'] as const) {
    const m = buildDeliveryMessage({ channel: 'web:s1', text: 'x', origin });
    assert.equal(m.senderId, WEB_UI_SENDER);
    assert.equal(m.systemOrigin, origin);
    assert.deepEqual(m.raw, { source: 'web-ui', deliveryOrigin: origin });
  }
});

test('raw carries the origin source, and the caller may add fields but not replace it', () => {
  const resume = buildDeliveryMessage({
    channel: 'C1', text: 'reminder', origin: 'resume',
    raw: { originalMessage: 'the first ask', source: 'nope' },
  });
  assert.deepEqual(resume.raw, { source: 'rate-limit-resume', deliveryOrigin: 'resume', originalMessage: 'the first ask' });
  const wake = buildDeliveryMessage({ channel: 'C1', text: 'n', origin: 'external-signal', tag: 'wp_1' });
  assert.deepEqual(wake.raw, { source: 'external-signal', deliveryOrigin: 'external-signal', tag: 'wp_1' });
  assert.match(wake.ref.messageId, /^cb_wp_1_\d+$/);
});

test('a human-typed message and an ask-user answer differ only by their recorded delivery origin', () => {
  const typed = buildDeliveryMessage({ channel: 'web:s1', text: 'x', origin: 'web-user' });
  const answer = buildDeliveryMessage({ channel: 'web:s1', text: 'x', origin: 'ask-user-answer' });
  assert.equal(typed.senderId, answer.senderId);
  assert.equal(typed.systemOrigin, answer.systemOrigin);
  assert.equal((typed.raw as any).deliveryOrigin, 'web-user');
  assert.equal((answer.raw as any).deliveryOrigin, 'ask-user-answer');
});

test('delivery routes a fully-formed turn ctx through the runtime adapter', async () => {
  const adapter = { name: 'mock' } as any;
  setOrchestrationRuntime({ adapter });
  const routed: any[] = [];
  await deliverToSession({
    channel: 'C1', text: 'hello', origin: 'web-user',
    route: async (ctx) => { routed.push(ctx); },
  });
  assert.equal(routed.length, 1);
  assert.equal(routed[0].channel, 'C1');
  assert.equal(routed[0].adapter, adapter, 'adapter comes from the runtime, not the caller');
  assert.equal(routed[0].threadAnchorId, null);
  assert.equal(routed[0].hasFiles, false);
  assert.equal(routed[0].userMessage, 'hello');
  assert.equal(routed[0].agentMessage, 'hello');
  assert.equal(routed[0].message.senderId, WEB_UI_SENDER);
});

test('delivery forwards the origin\'s system origin onto the routed message', async () => {
  // Migrated from the deleted `session-send.test.ts`, where the wrapper passed the tag explicitly;
  // the origin now carries it, so the assertion holds through `deliverToSession` unchanged.
  setOrchestrationRuntime({ adapter: { name: 'mock' } as any });
  const calls: any[] = [];
  await deliverToSession({
    channel: 'C123', text: 'delivered', origin: 'agent-result',
    route: async (ctx) => { calls.push(ctx); },
  });

  assert.equal(calls[0].message.systemOrigin, 'agent-result');
});

test('an automatic delivery without an adapter or resolvable target fails back to its producer', async () => {
  const routed: any[] = [];
  await assert.rejects(deliverToSession({
    channel: 'C1', text: 'hello', origin: 'agent-result',
    route: async (ctx) => { routed.push(ctx); },
  }));
  assert.deepEqual(routed, [], 'unavailable transport cannot acknowledge a lost automatic event');
});


test('a waitpoint report can fold into a live turn without changing its callback identity', () => {
  const message = buildDeliveryMessage({ channel: 'web:s1', text: 'job finished', origin: 'external-signal', tag: 'wp_1' });
  assert.equal(message.senderId, WEB_UI_SENDER);
  assert.equal(message.systemOrigin, 'external-signal');
  assert.deepEqual(message.raw, { source: 'external-signal', deliveryOrigin: 'external-signal', tag: 'wp_1' });
  assert.match(message.ref.messageId, /^cb_wp_1_\d+$/);
  assert.equal(isInjectableMessage({ text: message.text, senderId: message.senderId }), true);
});
