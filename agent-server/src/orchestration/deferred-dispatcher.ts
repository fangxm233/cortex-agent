import type { PlatformAdapter } from '@platform/index.js';
import { getSettings } from '@core/settings.js';
import { runRegistry } from '@core/run-registry.js';
import { isRebuildHeld } from '@domain/system/rebuild-hold.js';
import { preflightFailover } from '@domain/runs/account-failover.js';
import { quotaPauseFor } from '@domain/costs/quota-admission.js';
import { createLogger } from '@core/log.js';
import { conduitQueues } from './conduit-queue.js';
import { quotaTurnContext, turnQuotaPause, type QuotaTurnContext } from './quota-turn-admission.js';
import { deferredDeliveries, deferredOrigin, deferredPrompt, type DeferredDeliveries } from './deferred-delivery.js';
import { publishDeliveryUncertain } from './quota-delivery-notices.js';
import { deliverToSession } from './session-gateway.js';
import type { AgentRunnerCtx } from './agent-runner-ctx.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import { dispatchStagger, selectionAccountKey, type DispatchStagger } from './dispatch-stagger.js';

const log = createLogger('deferred-dispatcher');
export interface DeferredDispatchDeps {
  service: DeferredDeliveries;
  context(channel: string): Promise<QuotaTurnContext>;
  ready(context: QuotaTurnContext): boolean;
  busy(channel: string): boolean;
  route(ctx: AgentRunnerCtx): Promise<void>;
  notify(batch: DeferredDeliveryBatch): Promise<void>;
  delay(ms: number): Promise<void>;
  /** The per-account start gap, shared with the resume pass. */
  stagger: DispatchStagger;
  /** The account a context's turn would run on. */
  accountKey(context: QuotaTurnContext): string;
  /** Whether a routed delivery actually started a turn (it was not held again). */
  started(channel: string): boolean;
}

function ready(context: QuotaTurnContext): boolean {
  if (turnQuotaPause(context.selection, 'automatic')) return false;
  if (getSettings().autoResume) return true;
  return !!quotaPauseFor(context.selection, 'automatic')
    && !!preflightFailover(context.selection, { quotaPurpose: 'automatic' });
}

export async function dispatchDeferredDeliveries(
  adapter: PlatformAdapter, options: Partial<DeferredDispatchDeps> & { skipChannels?: ReadonlySet<string> } = {},
): Promise<number> {
  const busy = (ch: string) => isRebuildHeld() || conduitQueues.has(ch) || runRegistry.getOwnByChannel(ch).length > 0;
  const deps: DeferredDispatchDeps = {
    service: deferredDeliveries, context: quotaTurnContext, ready, busy,
    route: ctx => deliverToSessionRoute(ctx), notify: publishDeliveryUncertain,
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    stagger: dispatchStagger, accountKey: context => selectionAccountKey(context.selection),
    started: ch => options.busy?.(ch) ?? busy(ch), ...options,
  };
  const targets = await deps.service.repo.pendingTargets();
  let started = 0;
  for (const target of targets) {
    if (options.skipChannels?.has(target.channel)) continue;
    if (await dispatchOne(target, adapter, deps)) started++;
  }
  await deps.service.notifyUncertain(deps.notify);
  return started;
}

/** The target's current context when its delivery may start now, else null. */
async function admissible(original: DeferredDeliveryTarget, deps: DeferredDispatchDeps): Promise<QuotaTurnContext | null> {
  if (deps.busy(original.channel)) return null;
  const current = await deps.context(original.channel).catch(() => null);
  return current?.target && deps.ready(current) ? current : null;
}

/** Wait out the account's gap first and claim after it: a batch claimed and then held through
 *  the wait was stranded as uncertain by a restart, and could not be sent by hand meanwhile. */
async function dispatchOne(
  original: DeferredDeliveryTarget, adapter: PlatformAdapter, deps: DeferredDispatchDeps,
): Promise<boolean> {
  let current = await admissible(original, deps);
  if (!current) return false;
  const key = deps.accountKey(current);
  const wait = deps.stagger.waitFor(key);
  if (wait > 0) {
    await deps.delay(wait); // Same resume-start gap as the resume dispatcher.
    deps.stagger.served(key);
    current = await admissible(original, deps);
    if (!current) return false;
  }
  const batch = await deps.service.claim(current.target!, original.sessionId);
  if (!batch) return false;
  try {
    logRouteAttempt(current, batch);
    await deliverToSession({
      channel: original.channel, text: deferredPrompt(batch), origin: deferredOrigin(batch),
      deliveryId: `deferred:${batch.id}`, deferredBatch: batch, adapter, route: deps.route,
    });
  } catch (error) {
    await deps.service.repo.retryBatch(batch.id, batch.attemptId!, 'Recovery admission failed before dispatch');
    log.warn(`Deferred delivery ${batch.id} retained: ${String(error)}`);
    return false;
  }
  if (!deps.started(original.channel)) return false;
  deps.stagger.started(key);
  return true;
}

/** A route attempt, not a receipt or a claim that a provider window reset. */
function logRouteAttempt(context: QuotaTurnContext, batch: DeferredDeliveryBatch): void {
  log.info('Deferred route attempt', {
    batchId: batch.id, attemptId: batch.attemptId, sessionId: batch.target.sessionId,
    backendSessionId: batch.target.backendSessionId, configuredSelection: context.selection,
    eventCount: batch.items.length, oldestCreatedAt: Math.min(...batch.items.map(item => item.createdAt)),
    consumedContinuation: batch.consumed,
    basis: 'passed-opening-admission-precheck; routing-and-actual-account-recheck-still-apply',
  });
}

// Dynamic import keeps the gateway -> runner -> admission direction acyclic at initialization.
async function deliverToSessionRoute(ctx: AgentRunnerCtx): Promise<void> {
  const { agentRunner } = await import('./agent-runner.js');
  await agentRunner.route(ctx);
}
