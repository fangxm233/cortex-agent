import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeferredDeliveryRepo } from '../../src/store/deferred-delivery-repo.js';
import { DeferredDeliveries } from '../../src/orchestration/deferred-delivery.js';
import { dispatchDeferredDeliveries } from '../../src/orchestration/deferred-dispatcher.js';
import { MockAdapter } from '../../src/platform/testing.js';
import { DispatchStagger } from '../../src/orchestration/dispatch-stagger.js';
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
const target = { sessionId: 's1', channel: 'web:s1', backend: 'claude', backendSessionId: 'b1' };
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'deferred-dispatch-')); dirs.push(dir);
  const service = new DeferredDeliveries(new DeferredDeliveryRepo(path.join(dir, 'queue.json')));
  await service.defer({ id: 'event-1', target, origin: 'monitor', text: 'GPU done', createdAt: 1 });
  const routed: any[] = []; const notified: any[] = []; const delayed: number[] = [];
  const deps = {
    service, context: async (_channel: string) => ({ target, selection: {} as any }), ready: () => true,
    busy: () => false, route: async (ctx: any) => { routed.push(ctx); },
    notify: async (batch: any) => { notified.push(batch); }, delay: async (ms: number) => { delayed.push(ms); },
    stagger: new DispatchStagger(30_000, () => clock.now), accountKey: (_context: any) => 'acct-a',
    started: (_channel: string) => true,
  };
  const clock = { now: 1_000 };
  return { service, deps, routed, notified, delayed, clock, adapter: new MockAdapter() };
}
test('soft/hard admission prevents all provider-bound routing while preserving reports', async () => {
  const r = await setup(); r.deps.ready = () => false;
  assert.equal(await dispatchDeferredDeliveries(r.adapter, r.deps), 0);
  assert.equal(r.routed.length, 0); assert.equal((await r.service.repo.pendingTargets()).length, 1);
});
test('busy, rebuild and autoResume-disabled decisions leave frozen contents queued', async () => {
  const r = await setup(); r.deps.busy = () => true;
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  r.deps.busy = () => false; r.deps.ready = () => false;
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.equal(r.routed.length, 0); assert.equal((await r.service.repo.pendingTargets()).length, 1);
});
test('recovery merges full event contents and pins the original session without acknowledging gateway admission', async () => {
  const r = await setup();
  await r.service.defer({ id: 'event-2', target, origin: 'worker-result', text: 'worker done', createdAt: 2 });
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.equal(r.routed.length, 1);
  assert.equal(r.routed[0].deferredBatch.target.backendSessionId, 'b1');
  assert.match(r.routed[0].agentMessage, /GPU done/); assert.match(r.routed[0].agentMessage, /worker done/);
  assert.equal((await r.service.repo.listBatches())[0].state, 'inflight');
  assert.equal((await r.service.repo.listBatches())[0].consumed, false);
  // New work the held reports set going, not the continuation of an interrupted turn.
  assert.equal(r.routed[0].message.systemOrigin, 'deferred');
  assert.equal(r.routed[0].message.raw.deliveryOrigin, 'deferred');
});
test('concurrent recovery wakes cannot claim the same batch twice', async () => {
  const r = await setup();
  await Promise.all([dispatchDeferredDeliveries(r.adapter, r.deps), dispatchDeferredDeliveries(r.adapter, r.deps)]);
  assert.equal(r.routed.length, 1);
});
test('failed admission requeues and preserves the existing thirty-second gap', async () => {
  const r = await setup(); r.deps.route = async () => { throw new Error('preparation failed'); };
  r.deps.stagger.started('acct-a');
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.deepEqual(r.delayed, [30_000]);
  assert.equal((await r.service.repo.listBatches())[0].state, 'pending');
});
test('the gap is waited before the claim, so the work stays sendable by hand through it', async () => {
  const r = await setup();
  r.deps.stagger.started('acct-a');
  let handSent: any = null;
  r.deps.delay = async (ms: number) => {
    r.delayed.push(ms);
    assert.deepEqual(await r.service.repo.listBatches(), [], 'no batch was frozen before the wait');
    handSent = await r.service.claim(target); // the person presses "send now" meanwhile
  };
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.deepEqual(r.delayed, [30_000]);
  assert.ok(handSent, 'the hand-sent path got the work');
  assert.equal(r.routed.length, 0, 'the dispatcher found nothing left to claim');
});
test('a restart during the gap leaves the event claimable, not uncertain', async () => {
  const r = await setup();
  r.deps.stagger.started('acct-a');
  let restarted = false;
  r.deps.ready = () => !restarted; // the process "stops" during the wait: nothing more is routed
  r.deps.delay = async () => { await r.service.repo.recoverClaims(); restarted = true; };
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.equal(r.routed.length, 0);
  assert.deepEqual(await r.service.repo.listBatches(), []);
  assert.equal((await r.service.repo.pendingTargets()).length, 1);
});
test('the stagger is per account and counts only turns that started', async () => {
  const r = await setup();
  const other = { ...target, sessionId: 's2', channel: 'web:s2' };
  const third = { ...target, sessionId: 's3', channel: 'web:s3' };
  await r.service.defer({ id: 'event-2', target: other, origin: 'monitor', text: 'two', createdAt: 2 });
  await r.service.defer({ id: 'event-3', target: third, origin: 'monitor', text: 'three', createdAt: 3 });
  const accounts: Record<string, string> = { 'web:s1': 'acct-a', 'web:s2': 'acct-b', 'web:s3': 'acct-a' };
  r.deps.context = async (channel: string) => ({ target: [target, other, third].find(t => t.channel === channel)!, selection: { channel } as any });
  r.deps.accountKey = (context: any) => accounts[context.selection.channel];
  r.deps.started = (channel: string) => channel !== 'web:s1'; // s1 was held again by admission
  assert.equal(await dispatchDeferredDeliveries(r.adapter, r.deps), 2);
  assert.deepEqual(r.routed.map(ctx => ctx.channel), ['web:s1', 'web:s2', 'web:s3']);
  assert.deepEqual(r.delayed, [], 'a held-again turn does not make acct-a wait, and acct-b never waits for acct-a');
  r.clock.now += 1;
  await r.service.defer({ id: 'event-4', target: other, origin: 'monitor', text: 'four', createdAt: 4 });
  const batch = (await r.service.repo.listBatches()).find(b => b.target.sessionId === 's2')!;
  await r.service.repo.finishBatch(batch.id, batch.attemptId!);
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.deepEqual(r.delayed, [29_999], 'acct-b started a turn a moment ago: the next one waits the rest of its gap');
});
test('channel rebinding retains original event as uncertain and never delivers to the new session', async () => {
  const r = await setup(); r.deps.context = async () => ({ target: { ...target, sessionId: 'new' }, selection: {} as any });
  await dispatchDeferredDeliveries(r.adapter, r.deps);
  assert.equal(r.routed.length, 0); assert.equal(r.notified.length, 1);
  assert.equal((await r.service.repo.listBatches())[0].state, 'uncertain');
});


test('dispatch audit identifies the batch but never treats routing as consumption or logs event text', async () => {
  const r = await setup(); const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await dispatchDeferredDeliveries(r.adapter, r.deps);
    const call = spy.mock.calls.find(args => args[1] === 'Deferred route attempt');
    assert.ok(call); const fields = call[2] as Record<string, unknown>;
    assert.equal(fields.sessionId, 's1'); assert.equal(fields.eventCount, 1);
    assert.equal(fields.consumedContinuation, false);
    assert.match(String(fields.basis), /recheck-still-apply/);
    assert.doesNotMatch(JSON.stringify(fields), /GPU done|window reset/i);
  } finally { spy.mockRestore(); }
});
