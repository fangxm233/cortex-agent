import type { PlatformAdapter, MessageRef, IncomingMessage } from '@platform/index.js';
import { SYNTHETIC_CALLBACK_SENDER } from '@platform/types.js';
import { conduitQueues, enqueue } from './conduit-queue.js';
import { trackPendingTask } from './busy-tracker.js';
import * as crypto from 'node:crypto';
import { getSessionAsync, setSessionAsync } from '@domain/sessions/session.js';
import { sessionStore, effectiveBackendSessionId } from '@store/session-registry-repo.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import { resolveBackendForChannel } from '@domain/agents/index.js';
import { resolveRecordedSelection, resolveRunSelection } from '@domain/runs/config-resolver.js';
import { registerSessionRecord } from '@domain/sessions/session-lifecycle.js';
import { createLogger } from '@core/log.js';
import { isDebugMode } from '@core/debug-mode.js';
import { publishSessionDebugUpdated } from './session-events.js';
import { isInjectableMessage, tryInjectIntoLiveTurn, type MidTurnInjectCtx } from './mid-turn-inject.js';
import { runRegistry } from '@core/run-registry.js';
import { prepareConversationRequest } from './conversation-request.js';
import { openTurn, buildInjectDeps } from './turn/turn.js';
import { recordHistory } from './transcript-sink.js';
import { cleanWorkspaceOf } from '@core/workspace.js';
import {
  acquireSessionUseLease, collectTurnFiles, type SessionUseLease,
} from './turn/turn-prep.js';
import { downloadMessageFiles, type InboundFiles } from './routing/file-handler.js';
import { acquireTurnMutationLock, type TurnMutationRelease } from './turn-mutation-lock.js';
import { isRebuildHeld, refuseTurnForRebuild } from '@domain/system/rebuild-hold.js';
import { admitOrDeferTurn, alreadyDeferredAutomatic, deferUnavailableTurn, persistQueuedAutomatic, retainRejectedTurn } from './quota-turn-admission.js';
import { deferredDeliveries, deferredPrompt, deliveryPurpose, quotaGatePurpose } from './deferred-delivery.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import { orchestrationBus } from './runtime.js';

const log = createLogger('agent-runner');

type Enqueuer = (channel: string, fn: () => Promise<void>) => boolean;
type Tracker = (delta: number) => void;
type PlatformFileLoader = () => Promise<InboundFiles>;
type Executor = (
  ctx: AgentRunnerCtx, mutationRelease: TurnMutationRelease, loadPlatformFiles: PlatformFileLoader,
) => Promise<void>;
/** Attempt mid-turn injection; true ⇒ the message was delivered into the live turn and must NOT
 *  be queued. Injectable so the routing branch is testable without a live backend. */
type Injector = (ctx: AgentRunnerCtx, loadPlatformFiles: PlatformFileLoader) => Promise<boolean>;

export interface AgentRunnerCtx {
  message: IncomingMessage;
  channel: string;
  adapter: PlatformAdapter;
  threadAnchorId: string | null;
  hasFiles: boolean;
  userMessage: string;
  agentMessage: string;
  mutationRelease?: TurnMutationRelease;
  /** Internal frozen outbox claim; never supplied by prompt text or an inbound platform payload. */
  deferredBatch?: DeferredDeliveryBatch;
  queuedDelivery?: DeferredDeliveryTarget;
  /** Once openTurn takes ownership, its receipt owns terminal transitions. */
  turnOpened?: boolean;
  /** Called instead of the refusal notice when a rebuild hold refuses this message: the sender has
   *  kept it to deliver after the restart, so nothing was lost. A throw falls back to the notice. */
  onRebuildHold?: () => Promise<void> | void;
}

export class AgentRunner {
  readonly _enqueue: Enqueuer;
  readonly _track: Tracker;
  /** Injectable for unit tests — allows verification of track(-1)-in-finally without spawning Claude. */
  readonly _execute: Executor;
  readonly _tryInject: Injector;
  readonly _admit: (ctx: AgentRunnerCtx) => Promise<boolean>;

  constructor(opts: { enqueue?: Enqueuer; track?: Tracker; execute?: Executor; tryInject?: Injector; admit?: (ctx: AgentRunnerCtx) => Promise<boolean> } = {}) {
    this._enqueue = opts.enqueue ?? enqueue;
    this._track = opts.track ?? trackPendingTask;
    this._execute = opts.execute ?? ((ctx, release, load) => this._executeReal(ctx, release, load));
    this._tryInject = opts.tryInject ?? ((ctx, load) => this._tryInjectReal(ctx, load));
    this._admit = opts.admit ?? admitOrDeferTurn;
  }

  async route(ctx: AgentRunnerCtx): Promise<void> {
    const mutationRelease = ctx.mutationRelease ?? await acquireTurnMutationLock(ctx.channel);
    const loadPlatformFiles = createPlatformFileLoader(ctx);
    let queued = false;
    try {
      queued = await this._routeWithAdmission(ctx, mutationRelease, loadPlatformFiles);
    } finally {
      if (!queued) mutationRelease();
    }
  }

  private async _routeWithAdmission(
    ctx: AgentRunnerCtx,
    mutationRelease: TurnMutationRelease,
    loadPlatformFiles: PlatformFileLoader,
  ): Promise<boolean> {
    // A rebuild can kill even an accepted live injection, so its hold still comes first.
    if (isRebuildHeld()) {
      await retainForRebuild(ctx);
      return false;
    }
    // A producer retry must not reinject an event already handed to the durable outbox.
    if (await alreadyDeferredAutomatic(ctx)) return false;
    // Existing work may keep running past a quota threshold. Deliver messages to that run first;
    // only a new opening turn needs admission. Frozen recovery batches keep their own receipts.
    if (!ctx.deferredBatch && await this._tryInject(ctx, loadPlatformFiles)) return false;
    return this._admitAndQueue(ctx, mutationRelease, loadPlatformFiles);
  }

  private async _admitAndQueue(
    ctx: AgentRunnerCtx,
    mutationRelease: TurnMutationRelease,
    loadPlatformFiles: PlatformFileLoader,
  ): Promise<boolean> {
    if (await this._admit(ctx)) return false;
    if (!await persistQueuedAutomatic(ctx)) return false;
    const { message, channel, adapter } = ctx;
    const markerRef = conduitQueues.has(channel)
      ? { conduit: channel, messageId: message.ref.messageId }
      : null;
    if (markerRef) await adapter.markQueued(markerRef).catch(() => {});
    this._track(+1);
    this._enqueue(channel, () => this._runQueued(ctx, markerRef, mutationRelease, loadPlatformFiles));
    return true;
  }

  private async _runQueued(
    ctx: AgentRunnerCtx,
    markerRef: MessageRef | null,
    mutationRelease: TurnMutationRelease,
    loadPlatformFiles: PlatformFileLoader,
  ): Promise<void> {
    try {
      if (!await claimQueuedDelivery(ctx)) return;
      if (await this._admit(ctx)) return;
      await this._execute(ctx, mutationRelease, loadPlatformFiles);
    } catch (error) {
      if (ctx.deferredBatch && !ctx.turnOpened) {
        await deferredDeliveries.repo.retryBatch(ctx.deferredBatch.id, ctx.deferredBatch.attemptId!, 'Failed before opening the turn');
      }
      throw error;
    } finally {
      mutationRelease();
      if (markerRef) await ctx.adapter.unmarkQueued(markerRef).catch(() => {});
      this._track(-1);
      await announceCompletedDelivery(ctx);
    }
  }

  /**
   * Production mid-turn injection: resolve this channel's live turn and session, then hand the
   * message to `mid-turn-inject`. Ordered cheapest-gate-first because route() is the hot path for
   * every inbound message — the store lookups only run once a live turn is actually present.
   */
  private async _tryInjectReal(ctx: AgentRunnerCtx, loadPlatformFiles: PlatformFileLoader): Promise<boolean> {
    try {
      const hasFiles = ctx.hasFiles || !!ctx.message.webAttachments?.length;
      if (!isInjectableMessage({ text: ctx.userMessage || '', senderId: ctx.message.senderId, hasFiles })) return false;
      if (!runRegistry.hasChannel(ctx.channel)) return false;
      const sessionId = await getSessionAsync(ctx.channel);
      if (!sessionId) return false;
      const session = await sessionStore.getById(sessionId);
      const injected = await tryInjectIntoLiveTurn(
        buildInjectDeps(sessionId, ctx.adapter), injectContext(ctx, sessionId, session, loadPlatformFiles),
      );
      // A person now waits on the live turn: the five-hour quota stop spares it from here on.
      if (injected && deliveryPurpose(ctx.message) === 'human') runRegistry.promoteHuman(sessionId);
      return injected;
    } catch (e) {
      // Never let the injection attempt break routing — fall back to the queue.
      log.warn('mid-turn injection attempt failed, falling back to the queue:', (e as Error).message);
      return false;
    }
  }

  /**
   * Resolve what a turn needs but is not part of it — the files and the session record (found or
   * created) with its use lease — and open the turn.
   */
  private async _executeReal(
    ctx: AgentRunnerCtx,
    mutationRelease: TurnMutationRelease,
    loadPlatformFiles: PlatformFileLoader,
  ): Promise<void> {
    const { message, channel, adapter, threadAnchorId, userMessage, agentMessage } = ctx;
    const turnFiles = await collectTurnFiles(message, loadPlatformFiles);
    const startTime = Date.now();
    const backend = resolveBackendForChannel(channel);
    const { lease, backendSessionId } = await bindTurnSession(ctx, backend);
    const session = lease.session;
    const target = { sessionId: session.sessionId, channel, backend: session.backend, backendSessionId };
    const batch = ctx.deferredBatch ?? (deliveryPurpose(message) === 'human' ? await deferredDeliveries.claim(target) : null);
    const prompt = batch && !ctx.deferredBatch ? `${agentMessage}\n\n${deferredPrompt(batch)}` : agentMessage;
    if (batch) ctx.deferredBatch = batch;
    ctx.turnOpened = true;
    await openTurn({
      channel, adapter, threadAnchorId,
      session: {
        sessionId: session.sessionId, backendSessionId,
        projectId: session.projectId ?? 'general', lease,
      },
      user: {
        text: userMessage || '',
        attachments: mergeAttachments(message.webAttachments, turnFiles.platformAttachments),
        ...(message.systemOrigin ? { systemOrigin: message.systemOrigin } : {}),
      },
      ledger: { userMessageTs: message.ref.messageId },
      trigger: 'user',
      origin: turnOrigin(message),
      delivery: batch ? deferredDeliveries.receipt(batch) : undefined,
      onInputNotDispatched: deliveryPurpose(message) === 'human' || !batch
        ? () => retainRejectedTurn(ctx) : undefined,
      startTime,
      mutationRelease,
      prepareRequest: (turnIds) => prepareConversationRequest({
        ids: turnIds, channel, session, userMessage: prompt,
        quotaPurpose: quotaGatePurpose(message),
        files: turnFiles.files, failedFiles: turnFiles.failures,
        onPromptBuilt: debugPromptRecorder(session.sessionId, channel),
      }),
    });
  }
}

/** In debug mode, the backend-ready prompt of each turn is kept in the session's history. */
function debugPromptRecorder(sessionId: string, channel: string): ((prompt: string) => void) | null {
  if (!isDebugMode()) return null;
  return (prompt) => recordHistory(
    conversationHistory.appendUserPrompt(sessionId, { agentMessage: prompt }),
    () => publishSessionDebugUpdated({ sessionId, channel }),
  );
}

/**
 * The session this turn runs on, with its use lease.
 *
 * The id is the STABLE tracking id: the registry binds channel → track id (not the backend id), and
 * everything downstream (publish / history / status / Destination) keys on it. The backend resume
 * target is resolved separately. A channel with no bound session yet (fresh Slack/Feishu/etc.)
 * mints + registers + binds a track id up front, unifying it with the web path
 * (createDirectSession pre-registers) so publish/history always have a stable key.
 */
async function bindTurnSession(
  ctx: AgentRunnerCtx,
  backend: string,
): Promise<{ lease: SessionUseLease; backendSessionId: string | null }> {
  const bound = await getSessionAsync(ctx.channel);
  if (bound) {
    const lease = await leaseSession(bound);
    return { lease, backendSessionId: effectiveBackendSessionId(lease.session) };
  }
  const sessionId = crypto.randomUUID();
  await registerSessionRecord(sessionStore, {
    sessionId, channel: ctx.channel, backend,
    label: ctx.userMessage?.substring(0, 60) ?? null,
    selection: resolveRecordedSelection({ channel: ctx.channel }),
    projectId: (await ctx.adapter.resolveInboundProject(ctx.channel)) ?? 'general',
  });
  await setSessionAsync(ctx.channel, sessionId);
  // Fresh: the backend self-assigns its id on this first turn.
  return { lease: await leaseSession(sessionId), backendSessionId: null };
}

async function leaseSession(sessionId: string): Promise<SessionUseLease> {
  const lease = await acquireSessionUseLease(sessionId);
  if (!lease) throw new Error(`Session not found or pending deletion: ${sessionId}`);
  return lease;
}

export const agentRunner = new AgentRunner();

// --- Helpers ---

/** Web uploads and platform downloads share one attachment list on the user's transcript row. */
function mergeAttachments(
  web: IncomingMessage['webAttachments'],
  platform: IncomingMessage['webAttachments'],
): IncomingMessage['webAttachments'] {
  const merged = [...(web ?? []), ...(platform ?? [])];
  return merged.length > 0 ? merged : undefined;
}

/** The delivery origin `session-gateway` stamped on the message, or `platform` for an inbound
 *  chat-platform message that never went through it. */
function turnOrigin(message: IncomingMessage): string {
  const origin = (message.raw as { deliveryOrigin?: unknown } | null | undefined)?.deliveryOrigin;
  return typeof origin === 'string' && origin ? origin : 'platform';
}

/** Platform files in the backend attachment shape, downloaded only when first asked for. */
function platformAttachmentLoader(load: PlatformFileLoader): NonNullable<MidTurnInjectCtx['prepareBackendAttachments']> {
  return async () => (await load()).files.map((file) => ({
    mimeType: file.mimetype,
    path: file.localPath,
    name: file.name,
  }));
}

function injectContext(
  ctx: AgentRunnerCtx, sessionId: string, session: Awaited<ReturnType<typeof sessionStore.getById>>, loadPlatformFiles: PlatformFileLoader,
): MidTurnInjectCtx {
  return {
    channel: ctx.channel,
    sessionId,
    selection: resolveRunSelection({ channel: ctx.channel, session }),
    workspace: cleanWorkspaceOf(session),
    text: ctx.userMessage || '',
    senderId: ctx.message.senderId,
    ...(ctx.message.systemOrigin ? { systemOrigin: ctx.message.systemOrigin } : {}),
    messageId: ctx.message.ref.messageId,
    attachments: ctx.message.webAttachments,
    hasPlatformFiles: ctx.hasFiles,
    prepareBackendAttachments: platformAttachmentLoader(loadPlatformFiles),
  };
}

/** Never inject into a process that the supervisor is about to replace. */
async function retainForRebuild(ctx: AgentRunnerCtx): Promise<void> {
  if (await deferUnavailableTurn(ctx)) return;
  const { channel, adapter, message } = ctx;
  log.info(`Refusing turn on ${channel}: supervisor rebuild in progress`);
  if (ctx.onRebuildHold) {
    try {
      await ctx.onRebuildHold();
      return;
    } catch (e) {
      log.warn(`Keeping the refused message on ${channel} failed: ${(e as Error).message}`);
    }
  }
  await refuseTurnForRebuild({
    adapter, channel, text: ctx.userMessage || '',
    interactive: message.senderId !== SYNTHETIC_CALLBACK_SENDER && !message.systemOrigin,
  });
}

function createPlatformFileLoader(ctx: AgentRunnerCtx): PlatformFileLoader {
  let pending: Promise<InboundFiles> | null = null;
  return () => {
    pending ??= downloadMessageFiles(ctx.message, ctx.hasFiles, ctx.adapter);
    return pending;
  };
}

/** Only opening turns use the outbox; successful normal live injections retain their existing ACK path. */
async function claimQueuedDelivery(ctx: AgentRunnerCtx): Promise<boolean> {
  if (!ctx.queuedDelivery) return true;
  const batch = await deferredDeliveries.claim(ctx.queuedDelivery);
  if (!batch) return false;
  ctx.deferredBatch = batch;
  if (batch.consumed || batch.items.length > 1) {
    ctx.agentMessage = deferredPrompt(batch);
    ctx.userMessage = ctx.agentMessage;
  }
  return true;
}

/** A batch that ended — delivered, or retained as uncertain — releases its session's claim, so
 *  events that queued behind it can be drained now rather than at the next unrelated wake. */
async function announceCompletedDelivery(ctx: AgentRunnerCtx): Promise<void> {
  if (!ctx.deferredBatch) return;
  const batches = await deferredDeliveries.repo.listBatches();
  const state = batches.find(batch => batch.id === ctx.deferredBatch!.id)?.state;
  if (state === 'done' || state === 'uncertain') {
    orchestrationBus()?.publish({ type: 'rate-limit.changed' });
  }
}
