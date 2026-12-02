import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeferredDeliveryRepo } from '../../src/store/deferred-delivery-repo.js';
import { DeferredDeliveries } from '../../src/orchestration/deferred-delivery.js';
import { dispatchDeferredDeliveries } from '../../src/orchestration/deferred-dispatcher.js';
import { MockAdapter } from '../../src/platform/testing.js';
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
const target = { sessionId: 's1', channel: 'web:s1', backend: 'claude', backendSessionId: 'b1' };
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'deferred-dispatch-')); dirs.push(dir);
  const service = new DeferredDeliveries(new DeferredDeliveryRepo(path.join(dir, 'queue.json')));
  await service.defer({ id: 'event-1', target, origin: 'monitor', text: 'GPU done', createdAt: 1 });
  const routed: any[] = []; const notified: any[] = []; const delayed: number[] = [];
  const deps = {
    service, context: async () => ({ target, selection: {} as any }), ready: () => true,
    busy: () => false, route: async (ctx: any) => { routed.push(ctx); },
    notify: async (batch: any) => { notified.push(batch); }, delay: async (ms: number) => { delayed.push(ms); },
  };
  return { service, deps, routed, notified, delayed, adapter: new MockAdapter() };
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
  await dispatchDeferredDeliveries(r.adapter, { ...r.deps, alreadyDispatched: 1 });
  assert.deepEqual(r.delayed, [30_000]);
  assert.equal((await r.service.repo.listBatches())[0].state, 'pending');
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
