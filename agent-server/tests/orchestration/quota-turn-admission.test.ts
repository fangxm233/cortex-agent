import { test } from 'vitest';
import assert from 'node:assert/strict';
import { admitOrDeferTurn, alreadyDeferredAutomatic, type QuotaTurnDeps } from '../../src/orchestration/quota-turn-admission.js';
const target = { sessionId: 's1', channel: 'web:s1', backend: 'claude', backendSessionId: 'b1' };
const selection = { backend: 'claude', model: 'opus', connection: 'school' } as any;
const pause = { kind: 'soft', provider: 'anthropic', route: 'school', windows: [] } as any;
function setup(origin = 'monitor') {
  const saved: any[] = []; const notices: any[] = [];
  const ctx = { channel: target.channel, message: { ref: { messageId: 'm1' }, raw: { deliveryOrigin: origin, deliveryId: 'source:1' } }, userMessage: 'report', adapter: {} } as any;
  const deps: QuotaTurnDeps = {
    context: async () => ({ target, selection }), ensureTarget: async () => target,
    pause: (_s, purpose) => purpose === 'human' ? null : pause,
    hasWaiting: async () => false, save: async item => { saved.push(item); },
    notify: async (_t, why) => { notices.push(why.kind); },
    retry: async () => {}, uncertain: async () => {},
  };
  return { ctx, deps, saved, notices };
}

test('durable source ownership is checked without invoking any quota policy', async () => {
  const r = setup(); const ids: string[] = [];
  r.deps.hasItem = async id => { ids.push(id); return true; };
  r.deps.pause = () => { throw new Error('must not gate live delivery'); };
  assert.equal(await alreadyDeferredAutomatic(r.ctx, r.deps), true);
  assert.deepEqual(ids, ['delivery:source:1']);
});

test('a source without a delivery id retains its session and message identity', async () => {
  const r = setup(); const ids: string[] = [];
  delete r.ctx.message.raw.deliveryId;
  r.deps.hasItem = async id => { ids.push(id); return false; };
  assert.equal(await alreadyDeferredAutomatic(r.ctx, r.deps), false);
  assert.deepEqual(ids, ['s1:m1']);
});

test('human input and frozen batches do not take the live source retry shortcut', async () => {
  const r = setup('web-user');
  r.deps.context = async () => { throw new Error('must not look up source ownership'); };
  assert.equal(await alreadyDeferredAutomatic(r.ctx, r.deps), false);
  r.ctx.message.raw.deliveryOrigin = 'resume'; r.ctx.deferredBatch = { id: 'frozen' };
  assert.equal(await alreadyDeferredAutomatic(r.ctx, r.deps), false);
});

test('soft admission persists automatic input before acknowledgement and does not invoke a backend', async () => {
  const r = setup();
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), true);
  assert.equal(r.saved.length, 1); assert.equal(r.saved[0].text, 'report');
  assert.equal(r.saved[0].id, 'delivery:source:1'); assert.deepEqual(r.notices, ['soft']);
});
test('a persistence failure cannot be reported to the producer as accepted', async () => {
  const r = setup(); r.deps.save = async () => { throw new Error('disk full'); };
  await assert.rejects(admitOrDeferTurn(r.ctx, r.deps), /disk full/);
  assert.equal(r.notices.length, 0);
});
test('a person\'s input goes to the provider past any quota pause, a hard one included', async () => {
  const r = setup('web-user');
  r.deps.pause = () => ({ ...pause, kind: 'hard' });
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), false);
  assert.equal(r.saved.length, 0); assert.equal(r.notices.length, 0);
});
test('held reports sent on by hand pass a hard block; automatic ones stay held', async () => {
  const r = setup('worker-result'); let retried = 0;
  r.deps.pause = () => ({ ...pause, kind: 'hard' });
  r.deps.retry = async () => { retried++; };
  r.ctx.deferredBatch = { id: 'batch', attemptId: 'attempt', target, consumed: false };
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), true);
  assert.equal(retried, 1);
  r.ctx.message.raw.quotaBypass = true;
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), false);
  assert.equal(retried, 1);
});
test('new arrivals join existing durable backlog even after the quota gate clears', async () => {
  const r = setup('worker-result'); r.deps.pause = () => null; r.deps.hasWaiting = async () => true;
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), true);
  assert.equal(r.saved.length, 1); assert.equal(r.notices.length, 0);
});
test('pinned deferred delivery never follows a rebound channel into a different session', async () => {
  const r = setup('resume'); let uncertain = 0;
  r.ctx.deferredBatch = { id: 'batch', attemptId: 'attempt', target: { ...target, sessionId: 'original' } };
  r.deps.uncertain = async () => { uncertain++; };
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), true);
  assert.equal(uncertain, 1); assert.equal(r.saved.length, 0);
});

test('one routing pass reads the quota context and the source-retry check once', async () => {
  const r = setup(); let contexts = 0; const ids: string[] = [];
  r.deps.context = async () => { contexts++; return { target, selection }; };
  r.deps.hasItem = async id => { ids.push(id); return false; };
  assert.equal(await alreadyDeferredAutomatic(r.ctx, r.deps), false);
  assert.equal(await admitOrDeferTurn(r.ctx, r.deps), true);
  assert.equal(contexts, 1);
  assert.deepEqual(ids, ['delivery:source:1']);
  assert.equal(r.saved.length, 1);
});
