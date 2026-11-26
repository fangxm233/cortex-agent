import { createLogger } from '@core/log.js';
import { waitpointRepo, type Waitpoint } from '@store/waitpoint-repo.js';
import { buildExpiryNotice, buildSignalNotice } from '@domain/waitpoints/notices.js';
import { deliverToSession, type DeliverToSessionOptions, type DeliveryOrigin } from './session-gateway.js';
import { orchestrationAdapter } from './runtime.js';

const log = createLogger('waitpoint-notifier');

export interface WaitpointNotifierDeps {
  repo: Pick<typeof waitpointRepo, 'get' | 'list' | 'update'>;
  /** Resolves after admission or durable quota handoff, NOT model consumption. Throws on refusal. */
  deliver: (channel: string, text: string, tag: string, deliveryId?: string) => Promise<void>;
  now: () => number;
}

/**
 * Open the wake turn. A supervisor rebuild refuses new turns, and without `onRebuildHold` the
 * runner would answer that with a "dropped" notice and return normally — the wake would then be
 * stamped delivered and never retried. Throwing instead puts `delivery.pending` back, and the sweep
 * delivers it once the hold lifts (or after the restart, from disk).
 */
export async function deliverWakeTurn(
  channel: string,
  text: string,
  tag: string,
  gateway: (opts: DeliverToSessionOptions) => Promise<void> = deliverToSession,
  origin: DeliveryOrigin = 'external-signal',
  deliveryId?: string,
): Promise<void> {
  if (gateway === deliverToSession && !orchestrationAdapter()) throw new Error('no adapter; wake stays pending');
  let held = false;
  await gateway({ channel, text, origin, tag, deliveryId, onRebuildHold: () => { held = true; } });
  if (held) throw new Error('refused by a supervisor rebuild; retrying once it is over');
}

export const productionNotifierDeps: WaitpointNotifierDeps = {
  repo: waitpointRepo,
  deliver: (channel, text, tag, deliveryId) => deliverWakeTurn(channel, text, tag, undefined, undefined, deliveryId),
  now: () => Date.now(),
};

/** Coalesce timers, keyed by waitpoint id. In-memory only — a lost timer is recovered by the sweep. */
const pendingTimers = new Map<string, NodeJS.Timeout>();

type WakeHandoff = NonNullable<Waitpoint['delivery']['handoff']>;

function freezeWake(wp: Waitpoint, now: number): WakeHandoff {
  const fresh = wp.signals.filter((s) => !s.deliveredAt);
  const start = wp.signals.findIndex((s) => !s.deliveredAt);
  const expired = wp.state === 'expired';
  const kind = expired ? `expiry:${wp.expiresAt}` : `signals:${Math.max(0, start)}-${wp.signals.length}`;
  const text = expired ? buildExpiryNotice(wp, now, fresh) : buildSignalNotice(wp, {
    signals: fresh.length > 0 ? fresh : wp.signals.slice(-1), now, heldByCap: wp.delivery.heldByCap === true,
  });
  return { deliveryId: `waitpoint:${wp.id}:${kind}:fires:${wp.fires}`,
    text, signalEnd: wp.signals.length, fires: wp.fires, expired };
}

/** Advance only the frozen source range; a fire/expiry arriving during the await is still owed. */
async function confirmWake(id: string, handoff: WakeHandoff, deps: WaitpointNotifierDeps): Promise<void> {
  await deps.repo.update(id, (current) => {
    for (const signal of current.signals.slice(0, handoff.signalEnd)) signal.deliveredAt ??= deps.now();
    current.delivery.pending = current.state !== 'cancelled'
      && (current.fires > handoff.fires || (current.state === 'expired' && !handoff.expired));
    current.delivery.inFlight = false;
    current.delivery.lastError = null;
    if (!current.delivery.pending) current.delivery.heldByCap = false;
    delete current.delivery.handoff;
    return { next: current, result: undefined };
  });
}

async function retainWake(id: string, error: unknown, deps: WaitpointNotifierDeps): Promise<void> {
  const message = (error as Error).message;
  await deps.repo.update(id, (current) => {
    current.delivery.pending = current.state !== 'cancelled';
    current.delivery.inFlight = false;
    current.delivery.lastError = message;
    return { next: current, result: undefined };
  });
  log.error(`deliver ${id} failed, will retry: ${message}`);
}

/** Keep pending and the frozen identity on disk until the gateway accepts responsibility. */
async function deliverOne(id: string, deps: WaitpointNotifierDeps): Promise<boolean> {
  const wp = await deps.repo.update<Waitpoint | null>(id, (current) => {
    if (!current.delivery.pending || current.delivery.inFlight) return { next: current, result: null };
    current.delivery.handoff ??= freezeWake(current, deps.now());
    current.delivery.inFlight = true;
    current.delivery.attempts += 1;
    current.delivery.lastAt = deps.now();
    return { next: current, result: current };
  });
  if (!wp) return false;
  const handoff = wp.delivery.handoff!;
  try {
    await deps.deliver(wp.owner.channel, handoff.text, wp.id, handoff.deliveryId);
    await confirmWake(id, handoff, deps);
    log.info(`handed off ${wp.id} to ${wp.owner.channel}`);
    return true;
  } catch (error) {
    await retainWake(id, error, deps);
    return false;
  }
}

/**
 * Arrange for a fired waitpoint to be delivered: immediately, or after its coalesce window so a
 * burst of sibling signals (eight arms finishing at once) becomes one turn instead of eight.
 */
export function scheduleWaitpointDelivery(
  wp: Waitpoint,
  deps: WaitpointNotifierDeps = productionNotifierDeps,
): void {
  if (wp.coalesceMs <= 0) {
    void deliverOne(wp.id, deps).catch((e) => log.error(`deliver ${wp.id}: ${(e as Error).message}`));
    return;
  }
  if (pendingTimers.has(wp.id)) return;
  const timer = setTimeout(() => {
    pendingTimers.delete(wp.id);
    void deliverOne(wp.id, deps).catch((e) => log.error(`deliver ${wp.id}: ${(e as Error).message}`));
  }, wp.coalesceMs);
  timer.unref?.();
  pendingTimers.set(wp.id, timer);
}

/**
 * Drain every waitpoint carrying an undelivered wake. Used at boot (a restart drops the in-memory
 * coalesce timers) and on each sweep tick (retry after a delivery failure). Returns the count sent.
 */
export async function deliverPendingWaitpoints(
  deps: WaitpointNotifierDeps = productionNotifierDeps,
): Promise<number> {
  const all = await deps.repo.list();
  let delivered = 0;
  for (const wp of all) {
    if (!wp.delivery.pending) continue;
    if (await deliverOne(wp.id, deps)) delivered += 1;
  }
  return delivered;
}

/** Mark freshly expired waitpoints for delivery so their owner learns nobody ever signalled. */
export async function notifyWaitpointExpiry(
  expired: Waitpoint[],
  deps: WaitpointNotifierDeps = productionNotifierDeps,
): Promise<void> {
  for (const wp of expired) {
    await deps.repo.update(wp.id, (current) => {
      current.delivery.pending = true;
      return { next: current, result: undefined };
    });
    await deliverOne(wp.id, deps).catch((e) => log.error(`expiry notice ${wp.id}: ${(e as Error).message}`));
  }
}

/** Test hook: drop any armed coalesce timers. */
export function resetWaitpointTimers(): void {
  for (const timer of pendingTimers.values()) clearTimeout(timer);
  pendingTimers.clear();
}

/** Boot only: a claimed wake without confirmation may need to be delivered again. */
export async function restoreInterruptedDeliveries(deps: WaitpointNotifierDeps): Promise<void> {
  for (const wp of await deps.repo.list()) {
    if (!wp.delivery.inFlight) continue;
    await deps.repo.update(wp.id, current => {
      current.delivery.inFlight = false;
      current.delivery.pending = current.state !== 'cancelled';
      return { next: current, result: undefined };
    });
  }
}
