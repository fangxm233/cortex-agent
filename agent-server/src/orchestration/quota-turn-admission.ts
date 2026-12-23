import { randomUUID } from 'node:crypto';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { routeName } from '@domain/connections/index.js';
import { getThrottleState } from '@domain/costs/rate-limit-throttle.js';
import { quotaPauseFor, type QuotaPause } from '@domain/costs/quota-admission.js';
import { preflightFailover } from '@domain/runs/account-failover.js';
import { resolveRecordedSelection, resolveRunSelection } from '@domain/runs/config-resolver.js';
import { getSessionAsync, setSessionAsync } from '@domain/sessions/session.js';
import { registerSessionRecord } from '@domain/sessions/session-lifecycle.js';
import { sessionStore, effectiveBackendSessionId } from '@store/session-registry-repo.js';
import { pendingInjectionRepo } from '@store/pending-injection-repo.js';
import type { DeferredDeliveryItem, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import type { AgentRunnerCtx, QuotaTurnContext } from './agent-runner-ctx.js';
import { deferredDeliveries, deliveryPurpose, quotaGatePurpose, type DeliveryPurpose } from './deferred-delivery.js';
import { publishQuotaPause, publishDeliveryUncertain, notifyPlatformHold } from './quota-delivery-notices.js';
import { publishSessionMessage, publishSessionMessageUnsent } from './session-events.js';
import { orchestrationBus } from './runtime.js';
import { collectTurnFiles } from './turn/turn-prep.js';
import { downloadMessageFiles } from './routing/file-handler.js';

export type { QuotaTurnContext } from './agent-runner-ctx.js';
export interface QuotaTurnDeps {
  context(channel: string): Promise<QuotaTurnContext>;
  ensureTarget(ctx: AgentRunnerCtx): Promise<DeferredDeliveryTarget>;
  pause(selection: EngineSelection, purpose: DeliveryPurpose): QuotaPause | null;
  hasWaiting(sessionId: string): Promise<boolean>;
  hasItem?(id: string): Promise<boolean>;
  save(item: DeferredDeliveryItem): Promise<unknown>;
  holdHuman(ctx: AgentRunnerCtx, target: DeferredDeliveryTarget, pause: QuotaPause | null): Promise<void>;
  notify(target: DeferredDeliveryTarget, pause: QuotaPause): Promise<void>;
  retry(batchId: string, attemptId: string, reason: string): Promise<void>;
  uncertain(batchId: string, attemptId: string, reason: string): Promise<void>;
}

/** Admission uses the same authorized account failover candidate rules as the final run. */
export function turnQuotaPause(selection: EngineSelection, purpose: DeliveryPurpose): QuotaPause | null {
  const own = quotaPauseFor(selection, purpose) ?? legacyQuotaPause(selection, purpose);
  if (!own) return null;
  return preflightFailover(selection, { quotaPurpose: purpose }) ? null : own;
}

/** CLI warnings can precede the ordinary usage reader. Retain the existing active quota
 * windows for automatic admission too; never upgrade an outage/warning to a hard latch. */
function legacyQuotaPause(selection: EngineSelection, purpose: DeliveryPurpose): QuotaPause | null {
  if (purpose !== 'automatic') return null;
  const provider = selection.backend === 'claude' ? 'anthropic' : selection.provider;
  const route = routeName(selection);
  const row = getThrottleState().providers.find(item => item.provider === provider && item.route === route);
  const windows = row?.windows.filter(window => window.type !== 'outage' && window.resetsAt > Date.now() / 1000) ?? [];
  return provider && windows.length ? { kind: 'soft', provider, route, windows } : null;
}

export async function quotaTurnContext(channel: string): Promise<QuotaTurnContext> {
  const id = await getSessionAsync(channel);
  const session = id ? await sessionStore.getById(id) : null;
  const selection = resolveRunSelection({ channel, session });
  const target = session ? {
    sessionId: session.sessionId, channel, backend: session.backend,
    backendSessionId: effectiveBackendSessionId(session),
  } : null;
  return { target, selection };
}

const defaultDeps: QuotaTurnDeps = {
  context: quotaTurnContext, ensureTarget: ensureTurnTarget, pause: turnQuotaPause,
  hasWaiting: id => deferredDeliveries.hasWaiting(id),
  hasItem: id => deferredDeliveries.repo.hasItem(id),
  save: item => deferredDeliveries.defer(item), holdHuman: retainHumanUnsent,
  notify: publishQuotaPause,
  retry: (...args) => deferredDeliveries.repo.retryBatch(...args),
  uncertain: async (...args) => {
    await deferredDeliveries.repo.markUncertain(...args);
    await deferredDeliveries.notifyUncertain(publishDeliveryUncertain);
  },
};

/** The routing pass's quota context, read once and kept on the message. */
async function turnContext(ctx: AgentRunnerCtx, deps: QuotaTurnDeps): Promise<QuotaTurnContext> {
  ctx.quotaContext ??= await deps.context(ctx.channel);
  return ctx.quotaContext;
}

/** Check durable source ownership before trying live delivery, without applying a quota gate. */
export async function alreadyDeferredAutomatic(ctx: AgentRunnerCtx, deps: QuotaTurnDeps = defaultDeps): Promise<boolean> {
  if (deliveryPurpose(ctx.message) !== 'automatic' || ctx.deferredBatch || ctx.queuedDelivery) return false;
  const { target } = await turnContext(ctx, deps);
  const deferred = !!target && !!await deps.hasItem?.(deliveryItemId(ctx, target));
  if (!deferred && target) ctx.notAlreadyDeferred = true;
  return deferred;
}

/** True means durably held, not delivered/consumed. Failures propagate to the source's outbox. */
export async function admitOrDeferTurn(ctx: AgentRunnerCtx, deps: QuotaTurnDeps = defaultDeps): Promise<boolean> {
  const context = await turnContext(ctx, deps);
  if (await rejectChangedTarget(ctx, context.target, deps)) return true;
  const purpose = deliveryPurpose(ctx.message);
  if (purpose === 'automatic' && !ctx.deferredBatch && !ctx.queuedDelivery && context.target
    && !ctx.notAlreadyDeferred && await deps.hasItem?.(deliveryItemId(ctx, context.target))) return true;
  const pause = deps.pause(context.selection, quotaGatePurpose(ctx.message));
  const backlog = purpose === 'automatic' && !ctx.deferredBatch && !ctx.queuedDelivery && context.target
    && await deps.hasWaiting(context.target.sessionId);
  if (!pause && !backlog) return false;
  const target = context.target ?? await deps.ensureTarget(ctx);
  await retainAdmittedTurn(ctx, target, purpose, pause, deps);
  return true;
}

async function retainAdmittedTurn(
  ctx: AgentRunnerCtx, target: DeferredDeliveryTarget, purpose: DeliveryPurpose,
  pause: QuotaPause | null, deps: QuotaTurnDeps,
): Promise<void> {
  if (purpose === 'human') await deps.holdHuman(ctx, target, pause);
  else await retainAutomatic(ctx, target, deps);
  if (pause) await deps.notify(target, pause);
}

async function rejectChangedTarget(
  ctx: AgentRunnerCtx, target: DeferredDeliveryTarget | null, deps: QuotaTurnDeps,
): Promise<boolean> {
  const batch = ctx.deferredBatch;
  if (!batch) return false;
  const pinned = batch.target;
  const backendId = batch.receipt?.backendSessionId ?? pinned.backendSessionId;
  const same = target && target.sessionId === pinned.sessionId && target.backend === pinned.backend
    && target.channel === pinned.channel
    && (target.backendSessionId === backendId || (backendId === null && !batch.consumed));
  if (same) return false;
  await deps.uncertain(batch.id, batch.attemptId!, 'Original tracking/backend target changed');
  return true;
}

async function retainAutomatic(ctx: AgentRunnerCtx, target: DeferredDeliveryTarget, deps: QuotaTurnDeps): Promise<void> {
  const batch = ctx.deferredBatch;
  if (batch) return deps.retry(batch.id, batch.attemptId!, 'Quota admission deferred before dispatch');
  const raw = ctx.message.raw as { deliveryId?: string; deliveryOrigin?: string };
  const inserted = await deps.save({
    id: deliveryItemId(ctx, target),
    target, origin: raw?.deliveryOrigin ?? ctx.message.systemOrigin ?? 'scheduled',
    text: ctx.agentMessage ?? ctx.userMessage, createdAt: Date.now(),
  });
  // A duplicate hand-off changed nothing held: no wake for the dispatcher or the clients.
  if (inserted !== false) orchestrationBus()?.publish({ type: 'rate-limit.changed' });
}

async function ensureTurnTarget(ctx: AgentRunnerCtx): Promise<DeferredDeliveryTarget> {
  const existing = (await quotaTurnContext(ctx.channel)).target;
  if (existing) return existing;
  const sessionId = randomUUID();
  const selection = resolveRecordedSelection({ channel: ctx.channel });
  await registerSessionRecord(sessionStore, {
    sessionId, channel: ctx.channel, backend: selection.backend,
    label: ctx.userMessage?.slice(0, 60) ?? null, selection,
    projectId: await ctx.adapter.resolveInboundProject(ctx.channel) ?? 'general',
  });
  await setSessionAsync(ctx.channel, sessionId);
  return { sessionId, channel: ctx.channel, backend: selection.backend, backendSessionId: null };
}

function deliveryItemId(ctx: AgentRunnerCtx, target: DeferredDeliveryTarget): string {
  const raw = ctx.message.raw as { deliveryId?: string };
  return raw?.deliveryId ? `delivery:${raw.deliveryId}` : `${target.sessionId}:${ctx.message.ref.messageId}`;
}

export async function persistQueuedAutomatic(ctx: AgentRunnerCtx): Promise<boolean> {
  if (deliveryPurpose(ctx.message) !== 'automatic' || ctx.deferredBatch) return true;
  const target = (await turnContext(ctx, defaultDeps)).target ?? await ensureTurnTarget(ctx);
  const raw = ctx.message.raw as { deliveryId?: string; deliveryOrigin?: string };
  const inserted = await deferredDeliveries.defer({
    id: deliveryItemId(ctx, target), target,
    origin: raw?.deliveryOrigin ?? ctx.message.systemOrigin ?? 'scheduled',
    text: ctx.agentMessage, createdAt: Date.now(),
  });
  if (inserted) ctx.queuedDelivery = target;
  return inserted;
}

export async function deferUnavailableTurn(ctx: AgentRunnerCtx): Promise<boolean> {
  if (deliveryPurpose(ctx.message) !== 'automatic') return false;
  const target = (await quotaTurnContext(ctx.channel)).target ?? await ensureTurnTarget(ctx);
  await retainAutomatic(ctx, target, defaultDeps);
  return true;
}

/** A final local gate may close during prompt preparation; do not regate and lose its input. */
export async function retainRejectedTurn(ctx: AgentRunnerCtx): Promise<void> {
  const { target, selection } = await quotaTurnContext(ctx.channel);
  const pinned = target ?? await ensureTurnTarget(ctx);
  const pause = turnQuotaPause(selection, deliveryPurpose(ctx.message));
  if (deliveryPurpose(ctx.message) === 'human') await retainHumanUnsent(ctx, pinned, pause);
  else await retainAutomatic(ctx, pinned, defaultDeps);
  if (pause) await publishQuotaPause(pinned, pause);
}

/** The id a quota hold files a person's message under; a re-send of it keeps the same id. */
export function quotaUnsentId(sessionId: string, messageId: string): string {
  return `quota:${sessionId}:${messageId}`;
}

export async function retainHumanUnsent(
  ctx: AgentRunnerCtx, target: DeferredDeliveryTarget, pause: QuotaPause | null = null,
): Promise<void> {
  const id = quotaUnsentId(target.sessionId, ctx.message.ref.messageId);
  if ((await pendingInjectionRepo.listBySession(target.sessionId)).some(row => row.id === id)) return;
  const createdAt = new Date().toISOString();
  const files = await collectTurnFiles(ctx.message, () => downloadMessageFiles(ctx.message, ctx.hasFiles, ctx.adapter));
  const attachments = [...(ctx.message.webAttachments ?? []), ...(files.platformAttachments ?? [])];
  const session = await sessionStore.getById(target.sessionId);
  await pendingInjectionRepo.add({
    id, sessionId: target.sessionId, channel: ctx.channel, messageId: ctx.message.ref.messageId,
    backend: target.backend, selection: resolveRunSelection({ channel: ctx.channel, session }),
    text: ctx.userMessage, agentMessage: ctx.agentMessage, attachments,
    ...(ctx.message.senderId ? { senderId: ctx.message.senderId } : {}),
    threadAnchorId: ctx.threadAnchorId,
    createdAt, unsentAt: createdAt,
  });
  publishSessionMessage({
    sessionId: target.sessionId, channel: ctx.channel, role: 'user', text: ctx.userMessage,
    ts: createdAt, pending: true, pendingId: id, attachments,
  });
  publishSessionMessageUnsent({ sessionId: target.sessionId, channel: ctx.channel, pendingId: id, messageTs: createdAt });
  // Slack, Feishu and the like have no unsent row: the person is told there, and the message is
  // sent again on its own once the quota allows (quota-unsent-resend.ts).
  await notifyPlatformHold({
    adapter: ctx.adapter, channel: ctx.channel, sessionId: target.sessionId,
    message: ctx.message.ref, threadAnchorId: ctx.threadAnchorId, pause,
  });
}
