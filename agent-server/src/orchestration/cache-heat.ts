// How warm a Claude subscription session's prompt cache is, for the UI's cache indicator. Reads the
// same clock the keep-warm sweep uses (the last model call or keep-warm read), plans the refreshes
// the sweep will still make, and reports what the latest request actually read and wrote.

import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { routeName } from '@domain/connections/index.js';
import { resolveRunSelection } from '@domain/runs/config-resolver.js';
import { effectiveBackendSessionId, type Session } from '@store/session-registry-repo.js';
import { lastCacheRefresh, lastCacheUsage, type CacheRequestUsage } from '../agent-adapter/claude/cache-touch.js';
import type { StoredRefresh } from '../agent-adapter/claude/cache-identity-store.js';
import {
  KEEP_WARM_MAX_AGE_MS, KEEP_WARM_REFRESH_AGE_MS, cacheRefreshBlocked, keepWarmHours, largeClaudeSession,
  productionKeepWarmDeps, subscriptionSelection, type KeepWarmDeps,
} from './cache-keep-warm.js';

const HOUR_MS = 60 * 60_000;

export interface CacheHeatRequest {
  at: number;
  /** A model call of the session, or a keep-warm read of its cache. */
  source: 'turn' | 'refresh';
  readTokens: number;
  writeTokens: number;
  inputTokens: number;
}

export interface CacheHeat {
  /** Last read or write of the cache, epoch ms. */
  touchedAt: number;
  /** When the cache expires unless read again. */
  expiresAt: number;
  /** When it expires if nothing wakes the session: an hour after the last refresh keep-warm will
   *  make. Null when keep-warm will not refresh it again. */
  keepWarmUntil: number | null;
  /** When keep-warm reads it next; null when it will not. */
  nextRefreshAt: number | null;
  /** The latest request that touched the cache; null when none is on record. */
  lastRequest: CacheHeatRequest | null;
}

export interface CacheHeatDeps {
  keepWarm: KeepWarmDeps;
  /** The selection the next turn would use; null when it cannot resolve. */
  configuredSelection(session: Session): EngineSelection | null;
  lastUsage(transcriptPath: string): CacheRequestUsage | null;
  lastRefresh(backendSessionId: string): StoredRefresh | null;
}

const productionCacheHeatDeps: CacheHeatDeps = {
  keepWarm: productionKeepWarmDeps,
  configuredSelection: (session) => {
    try { return resolveRunSelection({ channel: session.channel, session }); } catch { return null; }
  },
  lastUsage: lastCacheUsage,
  lastRefresh: lastCacheRefresh,
};

/** The sweep reads a cache once it is KEEP_WARM_REFRESH_AGE_MS old, and again each time after, while
 *  the session's last model call is within its cap. A cache past the refresh window is left alone. */
export function keepWarmPlan(touchedAt: number, capEnd: number, now: number): { nextRefreshAt: number; warmUntil: number } | null {
  if (now - touchedAt >= KEEP_WARM_MAX_AGE_MS) return null;
  const next = Math.max(now, touchedAt + KEEP_WARM_REFRESH_AGE_MS);
  if (next > capEnd) return null;
  const last = next + Math.floor((capEnd - next) / KEEP_WARM_REFRESH_AGE_MS) * KEEP_WARM_REFRESH_AGE_MS;
  return { nextRefreshAt: next, warmUntil: last + HOUR_MS };
}

/** Only a subscription cache lives an hour; without a recorded identity, the configured route decides. */
function onSubscription(session: Session, deps: CacheHeatDeps, connections: readonly string[]): boolean {
  if (subscriptionSelection(session, deps.keepWarm, connections)) return true;
  const configured = deps.configuredSelection(session);
  return configured?.backend === 'claude' && connections.includes(routeName(configured));
}

/** When the sweep stops refreshing: the cap after the last model call. Null when it will not refresh. */
async function keepWarmCapEnd(session: Session, deps: KeepWarmDeps, transcript: string): Promise<number | null> {
  const settings = deps.settings();
  if (settings.hours <= 0 || !largeClaudeSession(session) || !deps.cacheIdentity(session)) return null;
  const selection = subscriptionSelection(session, deps, settings.subscriptionConnections);
  if (!selection || cacheRefreshBlocked(selection, deps.now())) return null;
  const active = deps.lastActivity(transcript);
  const expectation = active === null ? null : await deps.wakeExpectation(session);
  return expectation ? active! + keepWarmHours(expectation, settings.hours) * HOUR_MS : null;
}

function lastRequest(usage: CacheRequestUsage | null, refresh: StoredRefresh | null): CacheHeatRequest | null {
  const fromRefresh = refresh && refresh.readTokens !== undefined
    ? { at: refresh.at, source: 'refresh' as const, readTokens: refresh.readTokens, writeTokens: refresh.writeTokens ?? 0, inputTokens: 0 }
    : null;
  const fromTurn = usage ? { ...usage, source: 'turn' as const } : null;
  if (!fromRefresh || !fromTurn) return fromRefresh ?? fromTurn;
  return fromRefresh.at > fromTurn.at ? fromRefresh : fromTurn;
}

/** Null for a session without a Claude subscription cache or a transcript to date it. */
export async function cacheHeat(session: Session, deps: CacheHeatDeps = productionCacheHeatDeps): Promise<CacheHeat | null> {
  const backendSessionId = session.backend === 'claude' ? effectiveBackendSessionId(session) : null;
  const kw = deps.keepWarm;
  if (!backendSessionId || !onSubscription(session, deps, kw.settings().subscriptionConnections)) return null;
  const transcript = kw.transcriptPath(backendSessionId, session);
  const touchedAt = kw.lastTouch(transcript, backendSessionId, kw.cacheIdentity(session) ?? undefined);
  if (touchedAt === null) return null;
  const capEnd = await keepWarmCapEnd(session, kw, transcript);
  const plan = capEnd === null ? null : keepWarmPlan(touchedAt, capEnd, kw.now());
  return {
    touchedAt, expiresAt: touchedAt + HOUR_MS,
    keepWarmUntil: plan?.warmUntil ?? null, nextRefreshAt: plan?.nextRefreshAt ?? null,
    lastRequest: lastRequest(deps.lastUsage(transcript), deps.lastRefresh(backendSessionId)),
  };
}
