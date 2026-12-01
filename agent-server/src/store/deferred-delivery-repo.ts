import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { JsonRepository } from '@core/json-repository.js';
import { STORE_DIR } from '@core/paths.js';

export interface DeferredDeliveryTarget {
  sessionId: string;
  channel: string;
  backend: string;
  backendSessionId: string | null;
}

export interface DeferredDeliveryItem {
  id: string;
  target: DeferredDeliveryTarget;
  origin: string;
  text: string;
  createdAt: number;
}

export interface DeferredDeliveryReceipt {
  backendSessionId?: string;
  position?: string;
}

export interface DeferredDeliveryBatch {
  id: string;
  target: DeferredDeliveryTarget;
  itemIds: string[];
  /** Derived from the retained immutable items, including after acknowledgement. */
  items: DeferredDeliveryItem[];
  attemptId: string | null;
  state: 'pending' | 'inflight' | 'uncertain' | 'done';
  /** A retry with this flag continues the consumed turn; it must not resend its items. */
  consumed: boolean;
  receipt?: DeferredDeliveryReceipt;
  reason?: string;
  uncertainNotified: boolean;
}

type StoredBatch = Omit<DeferredDeliveryBatch, 'items'>;
interface DeferredDeliveryData {
  items: DeferredDeliveryItem[];
  batches: StoredBatch[];
}

function targetKey(target: DeferredDeliveryTarget): string {
  return JSON.stringify([target.sessionId, target.channel, target.backend, target.backendSessionId]);
}

function pendingItems(data: DeferredDeliveryData): DeferredDeliveryItem[] {
  const assigned = new Set(data.batches.flatMap(batch => batch.itemIds));
  return data.items.filter(item => !assigned.has(item.id));
}

/** One claim per session at a time. An uncertain batch is retained, never replayed, and does not
 *  hold back what came after it: it has no way out, so blocking on it stalled the session's every
 *  later delivery for good (2026-11-29). */
function blocked(data: DeferredDeliveryData, sessionId: string): boolean {
  return data.batches.some(batch => batch.target.sessionId === sessionId && batch.state === 'inflight');
}

function materialize(data: DeferredDeliveryData, batch: StoredBatch): DeferredDeliveryBatch {
  const items = new Map(data.items.map(item => [item.id, item]));
  return structuredClone({ ...batch, items: batch.itemIds.map(id => items.get(id)!) });
}

function freezeBatch(data: DeferredDeliveryData, sessionId: string): StoredBatch | null {
  const waiting = pendingItems(data).filter(item => item.target.sessionId === sessionId);
  const first = waiting[0];
  if (!first) return null;
  const key = targetKey(first.target);
  const batch: StoredBatch = {
    id: randomUUID(), target: structuredClone(first.target),
    itemIds: waiting.filter(item => targetKey(item.target) === key).map(item => item.id),
    attemptId: null, state: 'pending', consumed: false, uncertainNotified: false,
  };
  data.batches.push(batch);
  return batch;
}

function currentClaim(data: DeferredDeliveryData, batchId: string, attemptId: string): StoredBatch | undefined {
  return data.batches.find(batch =>
    batch.id === batchId && batch.state === 'inflight' && batch.attemptId === attemptId);
}

/** One session's deliveries still owed: unbatched items and those of batches waiting a retry. */
export interface HeldDeliverySummary {
  sessionId: string;
  channel: string;
  count: number;
  /** Epoch milliseconds of the oldest held item. */
  oldestAt: number;
  origins: string[];
}

function heldItems(data: DeferredDeliveryData): DeferredDeliveryItem[] {
  const byId = new Map(data.items.map(item => [item.id, item]));
  const retrying = data.batches.filter(batch => batch.state === 'pending')
    .flatMap(batch => batch.itemIds.map(id => byId.get(id)).filter((item): item is DeferredDeliveryItem => !!item));
  return [...pendingItems(data), ...retrying];
}

function summarize(items: DeferredDeliveryItem[]): HeldDeliverySummary[] {
  const sessions = new Map<string, HeldDeliverySummary>();
  for (const item of items) {
    const row = sessions.get(item.target.sessionId)
      ?? { sessionId: item.target.sessionId, channel: item.target.channel, count: 0, oldestAt: item.createdAt, origins: [] };
    row.count++;
    row.oldestAt = Math.min(row.oldestAt, item.createdAt);
    if (!row.origins.includes(item.origin)) row.origins.push(item.origin);
    sessions.set(item.target.sessionId, row);
  }
  return [...sessions.values()];
}

export class DeferredDeliveryRepo {
  private readonly repo: JsonRepository<DeferredDeliveryData>;

  constructor(filePath = path.join(STORE_DIR, 'deferred-deliveries.json')) {
    this.repo = new JsonRepository({
      filePath,
      defaultValue: () => ({ items: [], batches: [] }),
    });
  }

  /** Copy-on-write: a failed atomic write must not mutate JsonRepository's cached value. */
  private async mutate<R>(change: (data: DeferredDeliveryData) => R): Promise<R> {
    return this.repo.mutate(current => {
      const next = structuredClone(current);
      const result = change(next);
      return { next, result: structuredClone(result) };
    });
  }

  async putIfAbsent(item: DeferredDeliveryItem): Promise<boolean> {
    const snapshot = structuredClone(item);
    return this.mutate(data => {
      if (data.items.some(existing => existing.id === snapshot.id)) return false;
      data.items.push(snapshot);
      return true;
    });
  }

  async hasItem(id: string): Promise<boolean> {
    return (await this.repo.read()).items.some(item => item.id === id);
  }

  async pendingTargets(): Promise<DeferredDeliveryTarget[]> {
    const data = await this.repo.read();
    const retryTargets = data.batches.filter(batch => batch.state === 'pending').map(batch => batch.target);
    const targets = [...retryTargets, ...pendingItems(data).map(item => item.target)];
    const available = targets.filter(target => !blocked(data, target.sessionId));
    return structuredClone([...new Map(available.map(target => [targetKey(target), target])).values()]);
  }

  async retainedTargets(): Promise<DeferredDeliveryTarget[]> {
    const data = await this.repo.read();
    const targets = [...pendingItems(data).map(item => item.target),
      ...data.batches.filter(batch => batch.state !== 'done').map(batch => batch.target)];
    return structuredClone([...new Map(targets.map(target => [targetKey(target), target])).values()]);
  }

  async claimBatch(sessionId: string): Promise<DeferredDeliveryBatch | null> {
    return this.mutate(data => {
      if (blocked(data, sessionId)) return null;
      const retry = data.batches.find(batch => batch.target.sessionId === sessionId && batch.state === 'pending');
      const batch = retry ?? freezeBatch(data, sessionId);
      if (!batch) return null;
      batch.attemptId = randomUUID();
      batch.state = 'inflight';
      delete batch.reason;
      return materialize(data, batch);
    });
  }

  async markConsumed(batchId: string, attemptId: string, receipt?: DeferredDeliveryReceipt): Promise<boolean> {
    const snapshot = receipt ? structuredClone(receipt) : undefined;
    return this.mutate(data => {
      const batch = currentClaim(data, batchId, attemptId);
      if (!batch) return false;
      batch.consumed = true;
      if (snapshot) batch.receipt = snapshot;
      return true;
    });
  }

  /** Only proven-unsent attempts or consumed continuations may be retried by the caller. */
  async retryBatch(batchId: string, attemptId: string, reason?: string): Promise<void> {
    await this.transition(batchId, attemptId, 'pending', reason);
  }

  async finishBatch(batchId: string, attemptId: string): Promise<void> {
    await this.transition(batchId, attemptId, 'done');
  }

  async markUncertain(batchId: string, attemptId: string, reason: string): Promise<void> {
    await this.transition(batchId, attemptId, 'uncertain', reason);
  }

  private async transition(
    batchId: string, attemptId: string, state: StoredBatch['state'], reason?: string,
  ): Promise<void> {
    await this.mutate(data => {
      const batch = currentClaim(data, batchId, attemptId);
      if (!batch) return;
      batch.state = state;
      if (reason === undefined) delete batch.reason;
      else batch.reason = reason;
    });
  }

  async recoverClaims(): Promise<void> {
    await this.mutate(data => {
      const inflight = data.batches.filter(batch => batch.state === 'inflight');
      for (const batch of inflight) {
        batch.state = batch.consumed ? 'pending' : 'uncertain';
        batch.reason = batch.consumed ? 'Recovered consumed continuation' : 'Recovered unconfirmed delivery';
      }
    });
  }

  async listBatches(): Promise<DeferredDeliveryBatch[]> {
    const data = await this.repo.read();
    return data.batches.map(batch => materialize(data, batch));
  }

  async heldSummary(): Promise<HeldDeliverySummary[]> {
    return summarize(heldItems(await this.repo.read()));
  }

  /** A person drops a session's held deliveries. They close as done, so a producer retry of the
   *  same source is still recognised and not delivered again. Returns how many items closed. */
  async discardSession(sessionId: string): Promise<number> {
    return this.mutate(data => {
      let count = 0;
      for (const batch of data.batches) {
        if (batch.target.sessionId !== sessionId || batch.state !== 'pending') continue;
        batch.state = 'done';
        batch.reason = 'Discarded by user';
        count += batch.itemIds.length;
      }
      while (!blocked(data, sessionId)) {
        const batch = freezeBatch(data, sessionId);
        if (!batch) break;
        batch.state = 'done';
        batch.reason = 'Discarded by user';
        count += batch.itemIds.length;
      }
      return count;
    });
  }

  async markUncertainNotified(batchId: string): Promise<boolean> {
    return this.mutate(data => {
      const batch = data.batches.find(candidate => candidate.id === batchId);
      if (batch?.state !== 'uncertain' || batch.uncertainNotified) return false;
      batch.uncertainNotified = true;
      return true;
    });
  }

  flush(): Promise<void> {
    return this.repo.flush();
  }
}

export const deferredDeliveryRepo = new DeferredDeliveryRepo();
