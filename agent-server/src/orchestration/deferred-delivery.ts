import type { IncomingMessage } from '@platform/index.js';
import type { AgentResult } from '@core/types/agent-types.js';
import type { RunEvent } from '@domain/runs/events.js';
import type { RunObserver } from '@domain/runs/request.js';
import { publishDeliveryUncertain } from './quota-delivery-notices.js';
import {
  deferredDeliveryRepo, type DeferredDeliveryRepo, type DeferredDeliveryBatch,
  type DeferredDeliveryItem, type DeferredDeliveryTarget,
} from '@store/deferred-delivery-repo.js';

export type DeliveryPurpose = 'human' | 'automatic';
/** Batch states still owed a delivery. `uncertain` is retained for inspection, not owed. */
const OPEN_STATES = new Set<DeferredDeliveryBatch['state']>(['pending', 'inflight']);
const AUTOMATIC = new Set([
  'monitor', 'reminder', 'external-signal', 'team-lead', 'worker-result', 'worker-question',
  'agent-result', 'resume', 'deferred', 'scheduled',
]);

/** Origin is server-authored transport metadata, never inferred from prompt text or sender id. */
export function deliveryPurpose(message: IncomingMessage): DeliveryPurpose {
  const origin = (message.raw as { deliveryOrigin?: string })?.deliveryOrigin;
  return AUTOMATIC.has(origin ?? message.systemOrigin) ? 'automatic' : 'human';
}

/** Quota admission's view of a message: held work a person sent on by hand runs as their turn,
 *  past every quota pause and the stop. Everything else about it (retention, receipts) stays
 *  automatic. */
export function quotaGatePurpose(message: IncomingMessage): DeliveryPurpose {
  return (message.raw as { quotaBypass?: boolean })?.quotaBypass ? 'human' : deliveryPurpose(message);
}

/** A batch whose events the backend already read continues that interrupted turn; any other batch
 *  is new work the held reports set going. */
export function deferredOrigin(batch: DeferredDeliveryBatch): 'resume' | 'deferred' {
  return batch.consumed ? 'resume' : 'deferred';
}

export function deferredPrompt(batch: DeferredDeliveryBatch, now = Date.now()): string {
  if (batch.consumed) return `[Deferred delivery ${batch.id}] Continue the interrupted work in this backend history. Its event text was already consumed; do not request it again.`;
  const events = batch.items.map(item => {
    const age = Math.max(0, Math.floor((now - item.createdAt) / 1000));
    return `[${item.origin} · ${item.id} · created ${deferredTime(item.createdAt)} · queued ${age}s]\n${item.text}`;
  });
  return `[Deferred delivery ${batch.id}] Queued historical events, not newly issued instructions. Original send times and order are preserved; interpret earlier requests alongside later messages and the existing session history:\n\n${events.join('\n\n')}`;
}

function deferredTime(createdAt: number): string {
  return new Date(createdAt).toLocaleString('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'shortOffset',
  });
}

export interface DeferredReceipt extends RunObserver {
  complete(result: Pick<AgentResult, 'rateLimited'>, provenUnsent?: boolean): Promise<void>;
  failed(beforeDispatch: boolean, targetUnavailable?: boolean): Promise<void>;
}

/** Narrow ownership/receipt layer. It does not schedule jobs, cancel tools, or pick accounts. */
export class DeferredDeliveries {
  constructor(readonly repo: DeferredDeliveryRepo = deferredDeliveryRepo,
    private notify?: (batch: DeferredDeliveryBatch) => Promise<void>) {}

  async defer(item: DeferredDeliveryItem): Promise<boolean> {
    return this.repo.putIfAbsent(item);
  }

  async hasWaiting(sessionId: string): Promise<boolean> {
    if ((await this.repo.pendingTargets()).some(t => t.sessionId === sessionId)) return true;
    return (await this.repo.listBatches()).some(b => b.target.sessionId === sessionId && OPEN_STATES.has(b.state));
  }

  async claim(target: DeferredDeliveryTarget, originalSessionId = target.sessionId): Promise<DeferredDeliveryBatch | null> {
    const batch = await this.repo.claimBatch(originalSessionId);
    if (!batch) return null;
    const backendId = batch.receipt?.backendSessionId ?? batch.target.backendSessionId;
    const matches = batch.target.sessionId === target.sessionId && batch.target.channel === target.channel && batch.target.backend === target.backend
      && (backendId === target.backendSessionId || (backendId === null && !batch.consumed));
    if (matches) return batch;
    await this.repo.markUncertain(batch.id, batch.attemptId!, 'Original tracking/backend target changed');
    return null;
  }

  receipt(batch: DeferredDeliveryBatch): DeferredReceipt {
    return new BatchReceipt(this.repo, batch, this.notify ? () => this.notifyUncertain(this.notify!) : undefined);
  }

  async notifyUncertain(notify: (batch: DeferredDeliveryBatch) => Promise<void>): Promise<void> {
    const uncertain = (await this.repo.listBatches()).filter(b => b.state === 'uncertain' && !b.uncertainNotified);
    for (const batch of uncertain) {
      // The notification sink uses a stable history timestamp, making a crash-safe retry idempotent.
      await notify(batch);
      await this.repo.markUncertainNotified(batch.id);
    }
  }
}

class BatchReceipt implements DeferredReceipt {
  private writes: Promise<unknown> = Promise.resolve();
  private consumed: boolean;
  private targetMismatch = false;

  constructor(private repo: DeferredDeliveryRepo, private batch: DeferredDeliveryBatch,
    private onUncertain?: () => Promise<void>) {
    this.consumed = batch.consumed;
  }

  onEvent(event: RunEvent): void {
    if (event.type !== 'input_consumed') return;
    const expected = this.batch.receipt?.backendSessionId ?? this.batch.target.backendSessionId;
    if (expected && event.backendSessionId && expected !== event.backendSessionId) {
      this.targetMismatch = true;
      return;
    }
    this.consumed = true;
    this.writes = this.writes.then(() => this.repo.markConsumed(this.batch.id, this.batch.attemptId!, {
      backendSessionId: event.backendSessionId,
      ...(event.position ? { position: JSON.stringify(event.position) } : {}),
    }));
    // Keep rejection observed until complete() awaits and surfaces the original failed write.
    void this.writes.catch(() => {});
  }

  async complete(result: Pick<AgentResult, 'rateLimited'>, provenUnsent = false): Promise<void> {
    await this.writes;
    if (this.targetMismatch) return this.uncertain('Backend did not resume the original transcript');
    if (!this.consumed && !provenUnsent) return this.uncertain('No durable backend consumption receipt');
    if (result.rateLimited) return this.retry('Interrupted work retained for continuation');
    await this.repo.finishBatch(this.batch.id, this.batch.attemptId!);
  }

  async failed(beforeDispatch: boolean, targetUnavailable?: boolean): Promise<void> {
    await this.writes;
    if (targetUnavailable) return this.uncertain('Original backend transcript is unavailable');
    if (this.consumed || beforeDispatch) return this.retry('Turn could not complete');
    await this.uncertain('Turn interrupted before delivery acknowledgement');
  }

  private retry(reason: string): Promise<void> {
    return this.repo.retryBatch(this.batch.id, this.batch.attemptId!, reason);
  }

  private async uncertain(reason: string): Promise<void> {
    await this.repo.markUncertain(this.batch.id, this.batch.attemptId!, reason);
    await this.onUncertain?.();
  }
}

export const deferredDeliveries = new DeferredDeliveries(deferredDeliveryRepo, publishDeliveryUncertain);
