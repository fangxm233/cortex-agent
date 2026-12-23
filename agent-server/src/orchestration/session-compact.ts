import type { SessionContextUsage } from '@core/types/agent-types.js';
import { channelEngineBusy } from '@core/session-state.js';
import { getSessionAsync } from '@domain/sessions/session.js';
import {
  effectiveBackendSessionId,
  sessionStore,
  type Session,
} from '@store/session-registry-repo.js';
import { compactAgentContext, isSessionCompactionSupported } from '@domain/runs/compact.js';
import { forgetInjectedContext } from '@domain/memory/context-caches.js';
import { createLogger } from '@core/log.js';
import type { AgentCompactResult, Backend } from '../agent-adapter/types.js';
import { conduitQueues, enqueueAndWait } from './conduit-queue.js';
import { conversationEngineRequest } from './conversation-request.js';
import { publishSessionContextCompacted } from './session-events.js';

export type CompactSessionOutcome =
  | { ok: true; status: 'compacted' | 'not-needed'; contextUsage: SessionContextUsage | null }
  | { ok: false; reason: 'not-found' | 'unsupported' | 'running' };

export type CompactActiveSessionOutcome =
  | CompactSessionOutcome
  | { ok: false; reason: 'no-session' };

const log = createLogger('session-compact');

/** The session-record markers of context delivered into the conversation, which compaction drops. */
export interface DeliveredContextMarkers {
  /** Compaction removes the already-delivered [Board] block from backend history, so the
   *  delivery marker has to go with it or the block is never seen again. */
  clearBoardBlockDelivery(sessionId: string): Promise<unknown>;
  /** The same for the delivered [Authorized Paths] list of a clean session. */
  clearAllowedPathsBlockDelivery(sessionId: string): Promise<unknown>;
  /** The same for a team worker's [Worker] rules, and for a lead's [Team] rules and roster. */
  clearWorkerBlockDelivery(sessionId: string): Promise<unknown>;
}

export interface CompactSessionDeps {
  sessions: DeliveredContextMarkers & {
    getById(sessionId: string): Promise<Session | null>;
    updateContextUsage(sessionId: string, usage: SessionContextUsage | null): Promise<void>;
  };
  /** Forget the path rules and AGENTS.md files the hooks injected under these ids (see
   *  `forgetInjectedContext`). Absent: nothing is forgotten. */
  forgetHookCaches?(sessionIds: Array<string | null>): void;
  /** The registry's one answer to "may a command touch this session's pooled engine": see
   *  `core/session-state.ts`'s `channelEngineBusy`. */
  engineBusy(session: { sessionId: string; channel: string }): boolean;
  queue: {
    has(channel: string): boolean;
    run<T>(channel: string, fn: () => Promise<T>): Promise<T>;
  };
  supports(session: { backend: string }): boolean;
  /** Compact the session's live engine, which holds `backendSessionId`. */
  compactAgent(session: Session, backendSessionId: string): Promise<AgentCompactResult>;
  publish(event: {
    sessionId: string;
    channel: string;
    status: 'compacted';
    contextUsage: SessionContextUsage | null;
  }): void;
  now(): string;
}

const defaultDeps: CompactSessionDeps = {
  sessions: sessionStore,
  forgetHookCaches: (ids) => forgetInjectedContext(ids),
  engineBusy: (session) => channelEngineBusy(session.channel, session.sessionId),
  queue: {
    has: (channel) => conduitQueues.has(channel),
    run: enqueueAndWait,
  },
  supports: isSessionCompactionSupported,
  compactAgent: compactLiveEngine,
  publish: publishSessionContextCompacted,
  now: () => new Date().toISOString(),
};

/**
 * Compaction asks the pool for the session's engine exactly as the session's next turn would: the
 * same request (agent, selection, policy, route). Anything else is a different identity, and the pool
 * would respawn the process — compacting a fresh one and leaving the next turn to respawn it again.
 */
function compactLiveEngine(session: Session, backendSessionId: string): Promise<AgentCompactResult> {
  const { backend, channel } = session;
  return compactAgentContext({
    backend: backend as Backend,
    request: conversationEngineRequest({
      ids: {
        sessionId: session.sessionId, backendSessionId,
        projectId: session.projectId ?? 'general',
      },
      channel, session, trigger: 'manual-compact',
    }),
  });
}

function currentUsage(session: Session): SessionContextUsage | null {
  return session.contextUsage ?? null;
}

async function applyCompactResult(
  session: Session,
  result: AgentCompactResult,
  deps: CompactSessionDeps,
): Promise<CompactSessionOutcome> {
  if (result.status === 'not-needed') {
    return { ok: true, status: 'not-needed', contextUsage: currentUsage(session) };
  }
  const contextUsage = result.contextUsage
    ? { ...result.contextUsage, updatedAt: deps.now() }
    : null;
  await deps.sessions.updateContextUsage(session.sessionId, contextUsage);
  await forgetDeliveredContext(session.sessionId, [effectiveBackendSessionId(session)], deps);
  deps.publish({
    sessionId: session.sessionId,
    channel: session.channel,
    status: 'compacted',
    contextUsage,
  });
  return { ok: true, status: 'compacted', contextUsage };
}

/** Everything compaction drops that Cortex had recorded as delivered: the [Board], [Authorized
 *  Paths], [Worker] and [Team] markers on the session record, and the hooks' rules and AGENTS.md
 *  dedup caches. The next turn (and the next matching tool call) sends them again. */
async function forgetDeliveredContext(
  sessionId: string,
  backendSessionIds: Array<string | null>,
  deps: { sessions: DeliveredContextMarkers; forgetHookCaches?(sessionIds: Array<string | null>): void },
): Promise<void> {
  await deps.sessions.clearBoardBlockDelivery(sessionId);
  await deps.sessions.clearAllowedPathsBlockDelivery(sessionId);
  await deps.sessions.clearWorkerBlockDelivery(sessionId);
  deps.forgetHookCaches?.([sessionId, ...backendSessionIds]);
}

export interface AutoCompactionDeps {
  sessions: DeliveredContextMarkers & { getById(sessionId: string): Promise<Session | null> };
  forgetHookCaches?(sessionIds: Array<string | null>): void;
}

const defaultAutoCompactionDeps: AutoCompactionDeps = {
  sessions: sessionStore,
  forgetHookCaches: (ids) => forgetInjectedContext(ids),
};

/**
 * The engine compacted the conversation on its own (a `context_compacted` run event): forget what
 * it dropped exactly as a manual compaction does, so the injected context comes back instead of
 * being treated as still present. `backendSessionId` is the conversation the run was on, when the
 * caller knows it. Best-effort: a failure is logged, never thrown into the run.
 */
export async function onContextAutoCompacted(
  sessionId: string,
  backendSessionId: string | null = null,
  deps: AutoCompactionDeps = defaultAutoCompactionDeps,
): Promise<void> {
  try {
    const session = await deps.sessions.getById(sessionId);
    if (!session) return;
    // The run's backend id and the registry's may differ (a first turn, a rewind): clear both.
    await forgetDeliveredContext(sessionId, [backendSessionId, effectiveBackendSessionId(session)], deps);
  } catch (err: any) {
    log.warn(`forgetting compacted context failed (${sessionId}): ${err?.message || err}`);
  }
}

export async function compactActiveSessionContext(
  opts: { channel: string },
): Promise<CompactActiveSessionOutcome> {
  const sessionId = await getSessionAsync(opts.channel);
  if (!sessionId) return { ok: false, reason: 'no-session' };
  return compactSessionContext(sessionId);
}

export async function compactSessionContext(
  sessionId: string,
  deps: CompactSessionDeps = defaultDeps,
): Promise<CompactSessionOutcome> {
  const session = await deps.sessions.getById(sessionId);
  if (!session) return { ok: false, reason: 'not-found' };
  if (!deps.supports(session)) return { ok: false, reason: 'unsupported' };
  // Two questions, and they are not the same one: is the engine this command targets in use
  // (the registry), and is a compaction of this channel already queued (the conduit queue, which
  // is what serializes two compactions). The registry used to be asked twice under two names.
  const busy = deps.engineBusy(session) || deps.queue.has(session.channel);
  if (busy) return { ok: false, reason: 'running' };
  const backendSessionId = effectiveBackendSessionId(session);
  if (!backendSessionId) {
    return { ok: true, status: 'not-needed', contextUsage: currentUsage(session) };
  }
  return deps.queue.run(session.channel, async () => {
    const result = await deps.compactAgent(session, backendSessionId);
    return applyCompactResult(session, result, deps);
  });
}
