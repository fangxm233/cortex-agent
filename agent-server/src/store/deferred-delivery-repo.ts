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
  /** Epoch milliseconds the batch closed as done; absent on batches closed before it was kept. */
  doneAt?: number;
}

type StoredBatch = Omit<DeferredDeliveryBatch, 'items'>;
interface DeferredDeliveryData {
  items: DeferredDeliveryItem[];
  batches: StoredBatch[];
  /** Ids of items whose done batch was pruned, with the time it closed: enough to keep refusing
   *  a producer's retry of the same source without keeping its text. */
  doneIds?: Record<string, number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A done batch, and the items only it held, are kept this long for inspection. */
export const DONE_BATCH_RETENTION_MS = 7 * DAY_MS;
/** The ids of pruned items still refuse a duplicate hand-off for this long after they closed. */
export const DONE_ID_RETENTION_MS = 30 * DAY_MS;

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

type ItemIndex = Map<string, DeferredDeliveryItem>;

function itemIndex(data: DeferredDeliveryData): ItemIndex {
  return new Map(data.items.map(item => [item.id, item]));
}

function materialize(index: ItemIndex, batch: StoredBatch): DeferredDeliveryBatch {
  return structuredClone({ ...batch, items: batch.itemIds.map(id => index.get(id)!) });
}

/** Whether claimBatch would claim anything for the session; checked before copying the store. */
function claimable(data: DeferredDeliveryData, sessionId: string): boolean {
  if (blocked(data, sessionId)) return false;
  if (data.batches.some(batch => batch.target.sessionId === sessionId && batch.state === 'pending')) return true;
  return pendingItems(data).some(item => item.target.sessionId === sessionId);
}

function knownId(data: DeferredDeliveryData, id: string): boolean {
  return Object.hasOwn(data.doneIds ?? {}, id) || data.items.some(item => item.id === id);
}

/** Drop done batches past their retention, and the items only they held; their ids stay in the
 *  compact done index for the dedupe window. True when anything changed. */
function prune(data: DeferredDeliveryData, now: number): boolean {
  let changed = false;
  const index = itemIndex(data);
  const closedAt = (batch: StoredBatch) => batch.doneAt
    ?? Math.max(0, ...batch.itemIds.map(id => index.get(id)?.createdAt ?? 0));
  const expired = data.batches.filter(batch => batch.state === 'done' && closedAt(batch) < now - DONE_BATCH_RETENTION_MS);
  if (expired.length > 0) {
    const gone = new Set(expired);
    data.batches = data.batches.filter(batch => !gone.has(batch));
    const stillHeld = new Set(data.batches.flatMap(batch => batch.itemIds));
    const doneIds = data.doneIds ??= {};
    for (const batch of expired) {
      for (const id of batch.itemIds) if (!stillHeld.has(id)) doneIds[id] = closedAt(batch);
    }
    data.items = data.items.filter(item => stillHeld.has(item.id) || !Object.hasOwn(doneIds, item.id));
    changed = true;
  }
  for (const [id, at] of Object.entries(data.doneIds ?? {})) {
    if (at >= now - DONE_ID_RETENTION_MS) continue;
    delete data.doneIds![id];
    changed = true;
  }
  return changed;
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
  const byId = itemIndex(data);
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
  private readonly now: () => number;

  constructor(filePath = path.join(STORE_DIR, 'deferred-deliveries.json'), opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.repo = new JsonRepository({
      filePath,
      defaultValue: () => ({ items: [], batches: [] }),
      // Readers parse either form; the store is rewritten on most turns, so skip the indentation.
      compact: true,
    });
  }

  /**
   * Copy-on-write: a failed atomic write must not mutate JsonRepository's cached value.
   * `skip`, checked on the current value first, turns a call with nothing to change into a read:
   * no copy and no write. Every write also prunes what has outlived its retention.
   */
  private async mutate<R>(
    change: (data: DeferredDeliveryData) => R,
    skip?: { when: (data: DeferredDeliveryData) => boolean; result: R },
  ): Promise<R> {
    return this.repo.mutate(current => {
      if (skip?.when(current)) return { next: current, result: skip.result, skipWrite: true };
      const next = structuredClone(current);
      const result = change(next);
      prune(next, this.now());
      return { next, result: structuredClone(result) };
    });
  }

  async putIfAbsent(item: DeferredDeliveryItem): Promise<boolean> {
    const snapshot = structuredClone(item);
    return this.mutate(data => {
      data.items.push(snapshot);
      return true;
    }, { when: data => knownId(data, snapshot.id), result: false });
  }

  async hasItem(id: string): Promise<boolean> {
    return knownId(await this.repo.read(), id);
  }

  /** Whether the session still owes a delivery: an unbatched item, or a batch pending or in flight. */
  async hasOpenWork(sessionId: string): Promise<boolean> {
    const data = await this.repo.read();
    if (data.batches.some(batch => batch.target.sessionId === sessionId && (batch.state === 'pending' || batch.state === 'inflight'))) return true;
    return pendingItems(data).some(item => item.target.sessionId === sessionId);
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

  /** Nothing to claim (the common case for a person's turn) reads only and writes nothing. */
  async claimBatch(sessionId: string): Promise<DeferredDeliveryBatch | null> {
    return this.mutate<DeferredDeliveryBatch | null>(data => {
      const retry = data.batches.find(batch => batch.target.sessionId === sessionId && batch.state === 'pending');
      const batch = retry ?? freezeBatch(data, sessionId)!;
      batch.attemptId = randomUUID();
      batch.state = 'inflight';
      delete batch.reason;
      return materialize(itemIndex(data), batch);
    }, { when: data => !claimable(data, sessionId), result: null });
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
      if (state === 'done') batch.doneAt = this.now();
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
    const index = itemIndex(data);
    return data.batches.map(batch => materialize(index, batch));
  }

  /** One batch by id, or null once it is gone (pruned) or never existed. */
  async getBatch(batchId: string): Promise<DeferredDeliveryBatch | null> {
    const data = await this.repo.read();
    const batch = data.batches.find(candidate => candidate.id === batchId);
    return batch ? materialize(itemIndex(data), batch) : null;
  }

  /** Batches that turned uncertain and have not been announced yet. */
  async unnotifiedUncertain(): Promise<DeferredDeliveryBatch[]> {
    const data = await this.repo.read();
    const due = data.batches.filter(batch => batch.state === 'uncertain' && !batch.uncertainNotified);
    if (due.length === 0) return [];
    const index = itemIndex(data);
    return due.map(batch => materialize(index, batch));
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
        batch.doneAt = this.now();
        batch.reason = 'Discarded by user';
        count += batch.itemIds.length;
      }
      while (!blocked(data, sessionId)) {
        const batch = freezeBatch(data, sessionId);
        if (!batch) break;
        batch.state = 'done';
        batch.doneAt = this.now();
        batch.reason = 'Discarded by user';
        count += batch.itemIds.length;
      }
      return count;
    });
  }

  async markUncertainNotified(batchId: string): Promise<boolean> {
    const due = (data: DeferredDeliveryData) => {
      const batch = data.batches.find(candidate => candidate.id === batchId);
      return batch?.state === 'uncertain' && !batch.uncertainNotified ? batch : null;
    };
    return this.mutate(data => {
      due(data)!.uncertainNotified = true;
      return true;
    }, { when: data => !due(data), result: false });
  }

  flush(): Promise<void> {
    return this.repo.flush();
  }
}

export const deferredDeliveryRepo = new DeferredDeliveryRepo();
