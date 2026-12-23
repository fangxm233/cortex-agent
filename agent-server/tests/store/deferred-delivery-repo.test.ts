import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as atomic from '../../src/core/atomic-write.js';
import {
  DeferredDeliveryRepo, DONE_BATCH_RETENTION_MS, DONE_ID_RETENTION_MS,
  type DeferredDeliveryItem,
  type DeferredDeliveryTarget,
} from '../../src/store/deferred-delivery-repo.js';

const target: DeferredDeliveryTarget = {
  sessionId: 'session-a', channel: 'channel-a', backend: 'pi', backendSessionId: 'backend-a',
};
let directory: string;
let filePath: string;
let repo: DeferredDeliveryRepo;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'deferred-delivery-test-'));
  filePath = path.join(directory, 'deliveries.json');
  repo = new DeferredDeliveryRepo(filePath);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

function item(id = 'event-a', destination = target): DeferredDeliveryItem {
  return { id, target: { ...destination }, origin: 'notification', text: `Full text: ${id}`, createdAt: 10 };
}

async function claim(sessionId = target.sessionId) {
  const batch = await repo.claimBatch(sessionId);
  assert.ok(batch?.attemptId);
  assert.equal(batch.state, 'inflight');
  return { ...batch, attemptId: batch.attemptId };
}

function failNextWrite() {
  return vi.spyOn(atomic, 'atomicWrite').mockRejectedValueOnce(new Error('disk full'));
}

test('duplicate concurrent event handoffs retain the first immutable item', async () => {
  const original = item();
  const changed = { ...original, text: 'replacement', target: { ...target, channel: 'changed' } };
  assert.deepEqual(await Promise.all([repo.putIfAbsent(original), repo.putIfAbsent(changed)]), [true, false]);
  assert.deepEqual((await claim()).items, [original]);
});

test('a claim freezes current items and leaves later arrivals for the next batch', async () => {
  await repo.putIfAbsent(item('a'));
  await repo.putIfAbsent(item('b'));
  const first = await claim();
  await repo.putIfAbsent(item('c'));
  assert.deepEqual(first.itemIds, ['a', 'b']);
  assert.equal(await repo.claimBatch(target.sessionId), null);
  await repo.finishBatch(first.id, first.attemptId);
  const next = await claim();
  assert.notEqual(next.id, first.id);
  assert.deepEqual(next.itemIds, ['c']);
});

test('simultaneous claims cannot claim the same session twice', async () => {
  await repo.putIfAbsent(item());
  const batches = await Promise.all(Array.from({ length: 8 }, () => repo.claimBatch(target.sessionId)));
  assert.equal(batches.filter(Boolean).length, 1);
  assert.equal((await repo.listBatches()).length, 1);
});

test('empty sessions have no batch or pending target', async () => {
  assert.equal(await repo.claimBatch('missing'), null);
  assert.deepEqual(await repo.pendingTargets(), []);
  assert.deepEqual(await repo.listBatches(), []);
});

test('targets are deduplicated by every original destination field', async () => {
  const destinations = [target, { ...target, backendSessionId: null },
    { ...target, backend: 'claude' }, { ...target, channel: 'other' }];
  await Promise.all(destinations.map((destination, index) => repo.putIfAbsent(item(`${index}`, destination))));
  await repo.putIfAbsent(item('duplicate-target'));
  assert.deepEqual(await repo.pendingTargets(), destinations);
  const batch = await claim();
  assert.deepEqual(batch.target, target);
  assert.deepEqual(batch.itemIds, ['0', 'duplicate-target']);
  assert.deepEqual(await repo.pendingTargets(), []);
  await repo.finishBatch(batch.id, batch.attemptId);
  assert.deepEqual((await claim()).target, destinations[1]);
});

test('independent sessions remain claimable while another is inflight', async () => {
  const other = { ...target, sessionId: 'session-b' };
  await repo.putIfAbsent(item());
  await repo.putIfAbsent(item('other', other));
  await claim();
  assert.deepEqual(await repo.pendingTargets(), [other]);
  assert.deepEqual((await claim(other.sessionId)).target, other);
});

test('retry prioritizes the same frozen batch and gives it a new UUID attempt', async () => {
  await repo.putIfAbsent(item());
  const first = await claim();
  await repo.putIfAbsent(item('late'));
  await repo.retryBatch(first.id, first.attemptId, 'proven unsent');
  assert.deepEqual(await repo.pendingTargets(), [target]);
  const next = await claim();
  assert.equal(next.id, first.id);
  assert.notEqual(next.attemptId, first.attemptId);
  assert.match(next.attemptId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(next.itemIds, first.itemIds);
  assert.equal(next.consumed, false);
});

test('consumed retry preserves the receipt and continuation flag', async () => {
  await repo.putIfAbsent(item());
  const first = await claim();
  const receipt = { backendSessionId: 'observed-backend', position: 'position-1' };
  assert.equal(await repo.markConsumed(first.id, first.attemptId, receipt), true);
  await repo.retryBatch(first.id, first.attemptId, 'continue');
  const next = await claim();
  assert.equal(next.consumed, true);
  assert.deepEqual(next.receipt, receipt);
  assert.deepEqual(next.target, target);
});

test('stale attempts cannot consume, finish, retry, or mark uncertain a new claim', async () => {
  await repo.putIfAbsent(item());
  const first = await claim();
  await repo.retryBatch(first.id, first.attemptId);
  const current = await claim();
  assert.equal(await repo.markConsumed(first.id, first.attemptId), false);
  await repo.finishBatch(first.id, first.attemptId);
  await repo.retryBatch(first.id, first.attemptId, 'late');
  await repo.markUncertain(first.id, first.attemptId, 'late');
  assert.deepEqual(await repo.listBatches(), [current]);
});

test('callbacks cannot modify an attempt once it has returned to pending', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.retryBatch(batch.id, batch.attemptId);
  const pending = await repo.listBatches();
  assert.equal(await repo.markConsumed(batch.id, batch.attemptId), false);
  await repo.finishBatch(batch.id, batch.attemptId);
  await repo.markUncertain(batch.id, batch.attemptId, 'late');
  assert.deepEqual(await repo.listBatches(), pending);
});

test('an uncertain claim is never replayed, later events still flow, and notification is recorded once', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.markUncertain(batch.id, batch.attemptId, 'delivery unknown');
  assert.equal(await repo.claimBatch(target.sessionId), null);
  assert.deepEqual(await repo.pendingTargets(), []);
  await repo.putIfAbsent(item('late'));
  assert.deepEqual(await repo.pendingTargets(), [target]);
  const late = await claim();
  assert.deepEqual(late.itemIds, ['late']);
  await repo.finishBatch(late.id, late.attemptId);
  assert.deepEqual(await Promise.all([
    repo.markUncertainNotified(batch.id), repo.markUncertainNotified(batch.id),
  ]), [true, false]);
  await repo.retryBatch(batch.id, batch.attemptId);
  await repo.finishBatch(batch.id, batch.attemptId);
  const [uncertain] = await repo.listBatches();
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(uncertain.reason, 'delivery unknown');
  assert.equal(uncertain.uncertainNotified, true);
});

test('unknown batches and non-uncertain notification acknowledgements are no-ops', async () => {
  assert.equal(await repo.markConsumed('missing', 'attempt'), false);
  assert.equal(await repo.markUncertainNotified('missing'), false);
  await repo.retryBatch('missing', 'attempt');
  await repo.finishBatch('missing', 'attempt');
  await repo.markUncertain('missing', 'attempt', 'unknown');
  await repo.putIfAbsent(item());
  const batch = await claim();
  assert.equal(await repo.markUncertainNotified(batch.id), false);
  assert.deepEqual(await repo.listBatches(), [batch]);
});

test('reopening preserves pending retries unchanged', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.retryBatch(batch.id, batch.attemptId, 'unsent');
  const before = await repo.listBatches();
  repo = new DeferredDeliveryRepo(filePath);
  await repo.recoverClaims();
  assert.deepEqual(await repo.listBatches(), before);
  assert.equal((await claim()).id, batch.id);
});

test('reopening an unconsumed inflight claim makes it uncertain instead of replaying', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  repo = new DeferredDeliveryRepo(filePath);
  await repo.recoverClaims();
  const [recovered] = await repo.listBatches();
  assert.equal(recovered.id, batch.id);
  assert.equal(recovered.state, 'uncertain');
  assert.equal(recovered.consumed, false);
  assert.equal(await repo.claimBatch(target.sessionId), null);
  assert.equal(await repo.markConsumed(batch.id, batch.attemptId), false);
  await repo.finishBatch(batch.id, batch.attemptId);
  assert.equal((await repo.listBatches())[0].state, 'uncertain');
});

test('reopening a consumed inflight claim recovers only a continuation', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.markConsumed(batch.id, batch.attemptId, { position: 'read' });
  repo = new DeferredDeliveryRepo(filePath);
  await repo.recoverClaims();
  assert.equal((await repo.listBatches())[0].state, 'pending');
  const continuation = await claim();
  assert.equal(continuation.id, batch.id);
  assert.equal(continuation.consumed, true);
  assert.deepEqual(continuation.receipt, { position: 'read' });
  assert.notEqual(continuation.attemptId, batch.attemptId);
});

test('uncertainty and its notification marker survive repeated recovery', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.markUncertain(batch.id, batch.attemptId, 'unknown');
  await repo.markUncertainNotified(batch.id);
  const before = await repo.listBatches();
  repo = new DeferredDeliveryRepo(filePath);
  await repo.recoverClaims();
  await repo.recoverClaims();
  assert.deepEqual(await repo.listBatches(), before);
  assert.equal(await repo.markUncertainNotified(batch.id), false);
});

test('complete content and immutable ID tombstones survive finish and reopen', async () => {
  const original = { ...item('__proto__'), text: 'Full content 🪴\n'.repeat(20_000) };
  await repo.putIfAbsent(original);
  const batch = await claim();
  await repo.finishBatch(batch.id, batch.attemptId);
  repo = new DeferredDeliveryRepo(filePath);
  await repo.recoverClaims();
  assert.equal(await repo.putIfAbsent({ ...original, text: 'changed' }), false);
  const [done] = await repo.listBatches();
  assert.equal(done.state, 'done');
  assert.deepEqual(done.items, [original]);
  assert.deepEqual(await repo.pendingTargets(), []);
  assert.equal(await repo.claimBatch(target.sessionId), null);
  await repo.retryBatch(batch.id, batch.attemptId);
  assert.equal((await repo.listBatches())[0].state, 'done');
});

test('put snapshots caller input before awaiting persistence', async () => {
  const original = item();
  const expected = structuredClone(original);
  const putting = repo.putIfAbsent(original);
  original.target.channel = 'mutated';
  original.text = 'mutated';
  await putting;
  assert.deepEqual((await claim()).items, [expected]);
});

test('batch reads and target reads do not leak mutable aliases', async () => {
  await repo.putIfAbsent(item());
  const targets = await repo.pendingTargets();
  targets[0].backend = 'mutated';
  const batch = await claim();
  batch.target.channel = 'mutated';
  batch.items[0].target.backend = 'mutated';
  batch.items[0].text = 'mutated';
  batch.itemIds.push('mutated');
  const [read] = await repo.listBatches();
  assert.deepEqual(read.target, target);
  assert.deepEqual(read.items, [item()]);
  read.items[0].text = 'also mutated';
  assert.deepEqual((await repo.listBatches())[0].items, [item()]);
});

test('receipt input and output have no mutable aliases', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  const receipt = { backendSessionId: 'observed', position: 'read' };
  const marking = repo.markConsumed(batch.id, batch.attemptId, receipt);
  receipt.position = 'mutated';
  await marking;
  const [read] = await repo.listBatches();
  assert.deepEqual(read.receipt, { backendSessionId: 'observed', position: 'read' });
  read.receipt!.position = 'mutated';
  assert.equal((await repo.listBatches())[0].receipt?.position, 'read');
});

test('failed insertion does not leave an in-memory item or dedupe tombstone', async () => {
  await repo.putIfAbsent(item('existing'));
  failNextWrite();
  await assert.rejects(repo.putIfAbsent(item()), /disk full/);
  assert.deepEqual((await claim()).itemIds, ['existing']);
  assert.equal(await repo.putIfAbsent(item()), true);
});

test('failed claim neither freezes items nor changes the persisted state', async () => {
  await repo.putIfAbsent(item());
  const disk = await fs.readFile(filePath, 'utf8');
  failNextWrite();
  await assert.rejects(repo.claimBatch(target.sessionId), /disk full/);
  assert.deepEqual(await repo.listBatches(), []);
  assert.equal(await fs.readFile(filePath, 'utf8'), disk);
  assert.deepEqual((await claim()).itemIds, [item().id]);
});

test('failed consume keeps both memory and disk unconsumed', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  failNextWrite();
  await assert.rejects(repo.markConsumed(batch.id, batch.attemptId, { position: 'read' }), /disk full/);
  assert.deepEqual(await repo.listBatches(), [batch]);
  assert.deepEqual(await new DeferredDeliveryRepo(filePath).listBatches(), [batch]);
  assert.equal(await repo.markConsumed(batch.id, batch.attemptId), true);
});

test.each(['retry', 'finish', 'uncertain', 'recover'] as const)(
  'failed %s transition does not diverge from disk', async (transition) => {
    await repo.putIfAbsent(item());
    const batch = await claim();
    const operations = {
      retry: () => repo.retryBatch(batch.id, batch.attemptId),
      finish: () => repo.finishBatch(batch.id, batch.attemptId),
      uncertain: () => repo.markUncertain(batch.id, batch.attemptId, 'unknown'),
      recover: () => repo.recoverClaims(),
    };
    failNextWrite();
    await assert.rejects(operations[transition](), /disk full/);
    assert.deepEqual(await repo.listBatches(), [batch]);
    assert.deepEqual(await new DeferredDeliveryRepo(filePath).listBatches(), [batch]);
  },
);

test('failed uncertainty notification can be retried without losing the notification', async () => {
  await repo.putIfAbsent(item());
  const batch = await claim();
  await repo.markUncertain(batch.id, batch.attemptId, 'unknown');
  failNextWrite();
  await assert.rejects(repo.markUncertainNotified(batch.id), /disk full/);
  assert.equal(await repo.markUncertainNotified(batch.id), true);
});

test('flush waits for enqueued writes to become durable', async () => {
  const writes = [repo.putIfAbsent(item('a')), repo.putIfAbsent(item('b'))];
  await repo.flush();
  const reopened = new DeferredDeliveryRepo(filePath);
  assert.deepEqual((await reopened.claimBatch(target.sessionId))?.itemIds, ['a', 'b']);
  assert.deepEqual(await Promise.all(writes), [true, true]);
});

test('held summary counts unbatched items and retrying batches per session, not in-flight or done ones', async () => {
  const other = { ...target, sessionId: 'session-b', channel: 'channel-b' };
  await repo.putIfAbsent({ ...item('a'), createdAt: 30, origin: 'monitor' });
  await repo.putIfAbsent({ ...item('b'), createdAt: 20, origin: 'worker-result' });
  await repo.putIfAbsent(item('c', other));
  const first = await claim('session-b');
  await repo.retryBatch(first.id, first.attemptId, 'quota');
  assert.deepEqual(await repo.heldSummary(), [
    { sessionId: 'session-a', channel: 'channel-a', count: 2, oldestAt: 20, origins: ['monitor', 'worker-result'] },
    { sessionId: 'session-b', channel: 'channel-b', count: 1, oldestAt: 10, origins: ['notification'] },
  ]);
  await claim('session-a');
  assert.deepEqual((await repo.heldSummary()).map((row) => row.sessionId), ['session-b']);
});

test('discarding a session closes its held items as done, so a producer retry is still recognised', async () => {
  await repo.putIfAbsent(item('a'));
  await repo.putIfAbsent(item('b'));
  const batch = await claim();
  await repo.retryBatch(batch.id, batch.attemptId, 'quota');
  await repo.putIfAbsent(item('c'));
  assert.equal(await repo.discardSession('session-a'), 3);
  assert.deepEqual(await repo.heldSummary(), []);
  assert.deepEqual(await repo.pendingTargets(), []);
  assert.equal(await repo.putIfAbsent(item('a')), false);
  assert.ok((await repo.listBatches()).every((row) => row.state === 'done' && row.reason === 'Discarded by user'));
});

test('a claim with nothing claimable neither copies nor writes the store', async () => {
  await repo.putIfAbsent(item());
  const before = await fs.stat(filePath);
  const write = vi.spyOn(atomic, 'atomicWrite');
  assert.equal(await repo.claimBatch('session-without-work'), null);
  const batch = await claim();
  write.mockClear();
  assert.equal(await repo.claimBatch(target.sessionId), null, 'in flight: nothing more to claim');
  assert.equal(await repo.putIfAbsent(item()), false, 'a duplicate is refused without a write');
  assert.equal(await repo.markUncertainNotified(batch.id), false);
  assert.equal(write.mock.calls.length, 0);
  assert.ok(before.size > 0);
});

test('the store is written as compact JSON', async () => {
  await repo.putIfAbsent(item());
  const raw = await fs.readFile(filePath, 'utf8');
  assert.equal(raw.includes('\n'), false);
  assert.equal(JSON.parse(raw).items[0].id, item().id);
});

test('reads a store written with indentation by an older server', async () => {
  await fs.writeFile(filePath, JSON.stringify({ items: [item()], batches: [] }, null, 2));
  const reopened = new DeferredDeliveryRepo(filePath);
  assert.equal(await reopened.hasItem(item().id), true);
  assert.deepEqual((await reopened.claimBatch(target.sessionId))?.itemIds, [item().id]);
});

test('done batches are pruned after their retention, and their ids still refuse a duplicate', async () => {
  let now = 1_000_000_000_000;
  const clocked = new DeferredDeliveryRepo(filePath, { now: () => now });
  await clocked.putIfAbsent(item('old'));
  const first = await clocked.claimBatch(target.sessionId);
  await clocked.finishBatch(first!.id, first!.attemptId!);
  await clocked.putIfAbsent(item('kept'));
  now += DONE_BATCH_RETENTION_MS - 1;
  await clocked.putIfAbsent(item('later'));
  assert.equal((await clocked.listBatches()).length, 1, 'still inside the retention');

  now += 2;
  await clocked.putIfAbsent(item('trigger'));
  assert.deepEqual(await clocked.listBatches(), [], 'the done batch is gone');
  const disk = JSON.parse(await fs.readFile(filePath, 'utf8'));
  assert.deepEqual(disk.items.map((row: DeferredDeliveryItem) => row.id), ['kept', 'later', 'trigger']);
  assert.equal(await clocked.hasItem('old'), true, 'the pruned id is still known');
  assert.equal(await clocked.putIfAbsent(item('old')), false, 'a producer retry is still refused');
  assert.equal(await new DeferredDeliveryRepo(filePath).hasItem('old'), true, 'the index survives a restart');

  now += DONE_ID_RETENTION_MS;
  await clocked.putIfAbsent(item('much-later'));
  assert.equal(await clocked.hasItem('old'), false, 'the id is forgotten after the dedupe window');
});

test('pruning keeps uncertain, pending and in-flight batches and their items', async () => {
  let now = 1_000_000_000_000;
  const clocked = new DeferredDeliveryRepo(filePath, { now: () => now });
  const other = { ...target, sessionId: 'session-b' };
  const third = { ...target, sessionId: 'session-c' };
  await clocked.putIfAbsent(item('u'));
  await clocked.putIfAbsent(item('p', other));
  await clocked.putIfAbsent(item('i', third));
  const u = await clocked.claimBatch(target.sessionId);
  await clocked.markUncertain(u!.id, u!.attemptId!, 'unknown');
  const p = await clocked.claimBatch(other.sessionId);
  await clocked.retryBatch(p!.id, p!.attemptId!, 'quota');
  await clocked.claimBatch(third.sessionId);
  now += DONE_ID_RETENTION_MS * 2;
  await clocked.putIfAbsent(item('trigger'));
  assert.deepEqual((await clocked.listBatches()).map(batch => batch.state).sort(), ['inflight', 'pending', 'uncertain']);
  assert.deepEqual((await clocked.listBatches()).flatMap(batch => batch.itemIds).sort(), ['i', 'p', 'u']);
});

test('a done batch from before doneAt was kept ages by its newest item', async () => {
  const now = 1_000_000_000_000;
  const legacyDone = { id: 'legacy', target, itemIds: ['x'], attemptId: 'a', state: 'done', consumed: false, uncertainNotified: false };
  await fs.writeFile(filePath, JSON.stringify({ items: [{ ...item('x'), createdAt: now - DONE_BATCH_RETENTION_MS - 1 }], batches: [legacyDone] }));
  const clocked = new DeferredDeliveryRepo(filePath, { now: () => now });
  await clocked.putIfAbsent(item('trigger'));
  assert.deepEqual(await clocked.listBatches(), []);
  assert.equal(await clocked.hasItem('x'), true);
});

test('hasOpenWork sees unbatched items and pending or in-flight batches only', async () => {
  assert.equal(await repo.hasOpenWork(target.sessionId), false);
  await repo.putIfAbsent(item());
  assert.equal(await repo.hasOpenWork(target.sessionId), true);
  const batch = await claim();
  assert.equal(await repo.hasOpenWork(target.sessionId), true, 'in flight');
  await repo.markUncertain(batch.id, batch.attemptId, 'unknown');
  assert.equal(await repo.hasOpenWork(target.sessionId), false, 'uncertain is retained, not owed');
});
