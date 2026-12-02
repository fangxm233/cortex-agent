import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DeferredDeliveryRepo } from '../../src/store/deferred-delivery-repo.js';
import { DeferredDeliveries, deferredOrigin, deferredPrompt, deliveryPurpose } from '../../src/orchestration/deferred-delivery.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
const target = { sessionId: 's1', channel: 'web:s1', backend: 'claude', backendSessionId: 'b1' };
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'deferred-delivery-')); dirs.push(dir);
  const repo = new DeferredDeliveryRepo(path.join(dir, 'queue.json'));
  const service = new DeferredDeliveries(repo);
  return { repo, service };
}
async function add(service: DeferredDeliveries, id = 'monitor:1', text = 'GPU completed') {
  await service.defer({ id, target, origin: 'monitor', text, createdAt: 1 });
}

test('trusted automatic origins do not inherit a shared human sender identity', () => {
  for (const origin of ['monitor', 'external-signal', 'team-lead', 'worker-result', 'worker-question', 'agent-result', 'resume', 'deferred', 'scheduled']) {
    assert.equal(deliveryPurpose({ raw: { deliveryOrigin: origin }, senderId: 'cortex-web-ui' } as any), 'automatic');
  }
  for (const origin of ['web-user', 'ask-user-answer', undefined]) {
    assert.equal(deliveryPurpose({ raw: { deliveryOrigin: origin } } as any), 'human');
  }
});

test('a held batch opens new work; one the backend already read continues the interrupted turn', () => {
  assert.equal(deferredOrigin({ consumed: false } as any), 'deferred');
  assert.equal(deferredOrigin({ consumed: true } as any), 'resume');
});

test('frozen merged batch retains all events, deduplicates handoff and leaves new arrivals pending', async () => {
  const { service, repo } = await setup();
  await add(service); await add(service); await add(service, 'worker:2', 'worker finished');
  const batch = await service.claim(target);
  assert.equal(batch.items.length, 2);
  assert.match(deferredPrompt(batch), /GPU completed/); assert.match(deferredPrompt(batch), /worker finished/);
  await add(service, 'monitor:3', 'later event');
  const receipt = service.receipt(batch);
  receipt.onEvent({ type: 'input_consumed', backendSessionId: 'b1' } as any);
  await receipt.complete({ rateLimited: false, isError: false } as any);
  assert.equal((await repo.listBatches())[0].state, 'done');
  assert.deepEqual((await service.claim(target)).itemIds, ['monitor:3']);
});

test('quota rejection after consumption resumes backend history without repeating event text', async () => {
  const { service } = await setup(); await add(service);
  const batch = await service.claim(target);
  const receipt = service.receipt(batch);
  receipt.onEvent({ type: 'input_consumed', backendSessionId: 'b1', position: { before: 'u1' } } as any);
  await receipt.complete({ rateLimited: true } as any);
  const continuation = await service.claim(target);
  assert.equal(continuation.consumed, true);
  assert.doesNotMatch(deferredPrompt(continuation), /GPU completed/);
  assert.match(deferredPrompt(continuation), /continu/i);
});

test('gate rejection before any backend launch is retryable without falsely acknowledging content', async () => {
  const { service, repo } = await setup(); await add(service);
  const batch = await service.claim(target);
  await service.receipt(batch).complete({ rateLimited: true } as any, true);
  assert.equal((await repo.listBatches())[0].state, 'pending');
  assert.equal((await repo.listBatches())[0].consumed, false);
});

test('ambiguous backend delivery is retained uncertain, never auto-replayed, with one durable notice', async () => {
  const { service, repo } = await setup(); await add(service);
  const batch = await service.claim(target);
  const receipt = service.receipt(batch);
  receipt.onEvent({ type: 'engine_started', backendSessionId: 'b1' } as any);
  await receipt.complete({ rateLimited: true } as any);
  assert.equal((await repo.listBatches())[0].state, 'uncertain');
  assert.equal(await service.claim(target), null);
  const notices: string[] = [];
  await service.notifyUncertain(async b => { notices.push(b.id); });
  await service.notifyUncertain(async b => { notices.push(b.id); });
  assert.equal(notices.length, 1); assert.equal((await repo.listBatches())[0].items[0].text, 'GPU completed');
});

test('an uncertain batch stops counting as backlog; events after it are delivered normally', async () => {
  const { service } = await setup(); await add(service);
  const batch = await service.claim(target);
  assert.equal(await service.hasWaiting(target.sessionId), true);
  await service.receipt(batch).complete({ rateLimited: false } as any);
  assert.equal(await service.hasWaiting(target.sessionId), false, 'live delivery is not diverted forever');
  await add(service, 'lead:2', 'next instruction');
  assert.equal(await service.hasWaiting(target.sessionId), true);
  const next = await service.claim(target);
  assert.deepEqual(next.itemIds, ['lead:2']);
  assert.doesNotMatch(deferredPrompt(next), /GPU completed/);
});

test('a rebound channel or changed backend target cannot consume the original frozen batch', async () => {
  const { service, repo } = await setup(); await add(service);
  assert.equal(await service.claim({ ...target, backendSessionId: 'other' }), null);
  const batch = (await repo.listBatches())[0];
  assert.equal(batch.state, 'uncertain');
  assert.equal(batch.target.backendSessionId, 'b1');
});

test('retention protects pending, inflight and uncertain targets, but releases completed ones', async () => {
  const { service, repo } = await setup(); await add(service);
  assert.equal(await repo.hasItem('monitor:1'), true);
  assert.equal((await repo.retainedTargets()).length, 1);
  const batch = await service.claim(target);
  assert.equal((await repo.retainedTargets()).length, 1);
  await repo.markUncertain(batch.id, batch.attemptId!, 'ambiguous');
  assert.equal((await repo.retainedTargets()).length, 1);
});

test('recovery identifies original event time and age without reordering or reissuing consumed text', async () => {
  const { service } = await setup(); const createdAt = Date.parse('2026-11-27T03:08:40Z');
  const now = Date.parse('2026-11-27T04:31:37Z');
  await service.defer({ id: 'old-lead', target, origin: 'team-lead', text: 'do it now', createdAt });
  await service.defer({ id: 'new-monitor', target, origin: 'monitor', text: 'later result', createdAt: now - 1000 });
  const batch = await service.claim(target); const prompt = deferredPrompt(batch, now);
  assert.match(prompt, /not newly issued instructions/i); assert.match(prompt, /queued 4977s/);
  assert.match(prompt, /created .*2026.*GMT/); assert.match(prompt, /queued 1s/);
  assert.ok(prompt.indexOf('do it now') < prompt.indexOf('later result'));
  assert.doesNotMatch(deferredPrompt({ ...batch, consumed: true }, now), /do it now|queued 4977s/);
});
