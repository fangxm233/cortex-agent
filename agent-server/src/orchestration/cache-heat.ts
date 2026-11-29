// How warm a Claude subscription session's prompt cache is, for the UI's cache indicator. Reads the
// same clock the keep-warm sweep uses: the last model call or keep-warm read, and the cap the sweep
// would keep the cache warm to.

import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { routeName } from '@domain/connections/index.js';
import { resolveRunSelection } from '@domain/runs/config-resolver.js';
import { effectiveBackendSessionId, type Session } from '@store/session-registry-repo.js';
import {
  cacheRefreshBlocked, keepWarmHours, largeClaudeSession, productionKeepWarmDeps, subscriptionSelection,
  type KeepWarmDeps,
} from './cache-keep-warm.js';

const HOUR_MS = 60 * 60_000;

export interface CacheHeat {
  /** Last read or write of the cache, epoch ms. */
  touchedAt: number;
  /** When the cache expires unless read again. */
  expiresAt: number;
  /** Until when keep-warm will keep refreshing it; null when it will not. */
  keepWarmUntil: number | null;
}

export interface CacheHeatDeps {
  keepWarm: KeepWarmDeps;
  /** The selection the next turn would use; null when it cannot resolve. */
  configuredSelection(session: Session): EngineSelection | null;
}

const productionCacheHeatDeps: CacheHeatDeps = {
  keepWarm: productionKeepWarmDeps,
  configuredSelection: (session) => {
    try { return resolveRunSelection({ channel: session.channel, session }); } catch { return null; }
  },
};

/** Only a subscription cache lives an hour; without a recorded identity, the configured route decides. */
function onSubscription(session: Session, deps: CacheHeatDeps, connections: readonly string[]): boolean {
  if (subscriptionSelection(session, deps.keepWarm, connections)) return true;
  const configured = deps.configuredSelection(session);
  return configured?.backend === 'claude' && connections.includes(routeName(configured));
}

async function keepWarmUntil(session: Session, deps: KeepWarmDeps, transcript: string): Promise<number | null> {
  const settings = deps.settings();
  if (settings.hours <= 0 || !largeClaudeSession(session) || !deps.cacheIdentity(session)) return null;
  const selection = subscriptionSelection(session, deps, settings.subscriptionConnections);
  if (!selection || cacheRefreshBlocked(selection, deps.now())) return null;
  const active = deps.lastActivity(transcript);
  const expectation = active === null ? null : await deps.wakeExpectation(session);
  return expectation ? active! + keepWarmHours(expectation, settings.hours) * HOUR_MS : null;
}

/** Null for a session without a Claude subscription cache or a transcript to date it. */
export async function cacheHeat(session: Session, deps: CacheHeatDeps = productionCacheHeatDeps): Promise<CacheHeat | null> {
  const backendSessionId = session.backend === 'claude' ? effectiveBackendSessionId(session) : null;
  const kw = deps.keepWarm;
  if (!backendSessionId || !onSubscription(session, deps, kw.settings().subscriptionConnections)) return null;
  const transcript = kw.transcriptPath(backendSessionId, session);
  const touchedAt = kw.lastTouch(transcript, backendSessionId, kw.cacheIdentity(session) ?? undefined);
  if (touchedAt === null) return null;
  return { touchedAt, expiresAt: touchedAt + HOUR_MS, keepWarmUntil: await keepWarmUntil(session, kw, transcript) };
}
