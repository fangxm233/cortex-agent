// How warm a Claude subscription session's prompt cache is, for the UI's cache indicator. Reads the
// same clock the keep-warm sweep uses (the last model call or keep-warm read), plans the refreshes
// the sweep will still make, checks whether a message sent now would read that cache at all, and
// reports what the latest request actually read and wrote.

import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { routeName } from '@domain/connections/index.js';
import { quotaPauseFor, type QuotaPause } from '@domain/costs/quota-admission.js';
import { preflightFailover } from '@domain/runs/account-failover.js';
import { resolveRunSelection } from '@domain/runs/config-resolver.js';
import { effectiveBackendSessionId, type Session } from '@store/session-registry-repo.js';
import {
  cachePrefixIdentity, cacheSession, lastCacheRefresh, lastCacheUsage,
  type CacheRequestUsage, type CacheSessionIdentity,
} from '../agent-adapter/claude/cache-touch.js';
import type { StoredRefresh } from '../agent-adapter/claude/cache-identity-store.js';
import {
  KEEP_WARM_MAX_AGE_MS, KEEP_WARM_REFRESH_AGE_MS, cacheRefreshBlocked, conversationTurnSpec, keepWarmHours,
  largeClaudeSession, productionKeepWarmDeps, subscriptionSelection, type KeepWarmDeps,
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
  /** Why a message sent now would not read this cache; null when it would, or when that cannot be
   *  told (no recorded identity, or the cache has expired anyway). */
  miss: CacheMissReason | null;
}

/** account: it would run on another login; model: another model or thinking setting; prefix: the
 *  system prompt, tools, plugins or MCP servers changed; quota: it would wait past the expiry. */
export type CacheMissReason = 'account' | 'model' | 'prefix' | 'quota';

/** What a message the user sends now would run with. */
export interface NextTurn {
  selection: EngineSelection;
  /** cachePrefixIdentity of the spec it would spawn with; '' off Claude. */
  prefix: string;
  /** When a quota pause lets it start, epoch ms (Infinity without a known reset); null for now. */
  startsAt: number | null;
}

export interface CacheHeatDeps {
  keepWarm: KeepWarmDeps;
  /** The selection the next turn would use; null when it cannot resolve. */
  configuredSelection(session: Session): EngineSelection | null;
  lastUsage(transcriptPath: string): CacheRequestUsage | null;
  lastRefresh(backendSessionId: string): StoredRefresh | null;
  /** The account, model and prefix the cache was last written under. */
  cachedIdentity(backendSessionId: string): CacheSessionIdentity | null;
  /** Null when the next turn cannot be resolved. */
  nextTurn(session: Session, backendSessionId: string): NextTurn | null;
}

function pauseEnd(pause: QuotaPause): number {
  const resets = pause.windows.map((window) => (window.resetsAt === null ? Infinity : window.resetsAt * 1000));
  return resets.length ? Math.max(...resets) : Infinity;
}

/** A user message: the session's selection, on the failover login while its own is limited, held
 *  while a hard limit leaves no login free. Built the way the turn builds its spawn spec. */
export function nextUserTurn(session: Session, backendSessionId: string): NextTurn | null {
  try {
    const own = resolveRunSelection({ channel: session.channel, session });
    if (own.backend !== 'claude') return { selection: own, prefix: '', startsAt: null };
    const failover = preflightFailover(own, { quotaPurpose: 'human' });
    const selection = failover?.selection ?? own;
    const pause = failover ? null : quotaPauseFor(own, 'human');
    const prefix = cachePrefixIdentity(conversationTurnSpec(session, backendSessionId, selection));
    return { selection, prefix, startsAt: pause ? pauseEnd(pause) : null };
  } catch {
    return null;
  }
}

const productionCacheHeatDeps: CacheHeatDeps = {
  keepWarm: productionKeepWarmDeps,
  configuredSelection: (session) => {
    try { return resolveRunSelection({ channel: session.channel, session }); } catch { return null; }
  },
  lastUsage: lastCacheUsage,
  lastRefresh: lastCacheRefresh,
  cachedIdentity: cacheSession,
  nextTurn: nextUserTurn,
};

/** The API reads a cache only on the same account, model, thinking setting and prompt prefix. */
export function cacheMiss(cached: CacheSessionIdentity | null, next: NextTurn | null, expiresAt: number): CacheMissReason | null {
  if (!cached || !next) return null;
  if (next.startsAt !== null && next.startsAt >= expiresAt) return 'quota';
  const { selection } = next;
  if (selection.backend !== 'claude' || selection.model !== cached.selection.model
    || selection.thinking !== cached.selection.thinking) return 'model';
  if (routeName(selection) !== routeName(cached.selection)) return 'account';
  return next.prefix === cached.prefix ? null : 'prefix';
}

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
  const expiresAt = touchedAt + HOUR_MS;
  // Past expiry every message misses; the check is only worth building a spec while it is warm.
  const miss = kw.now() < expiresAt
    ? cacheMiss(deps.cachedIdentity(backendSessionId), deps.nextTurn(session, backendSessionId), expiresAt)
    : null;
  return {
    touchedAt, expiresAt,
    keepWarmUntil: plan?.warmUntil ?? null, nextRefreshAt: plan?.nextRefreshAt ?? null,
    lastRequest: lastRequest(deps.lastUsage(transcript), deps.lastRefresh(backendSessionId)),
    miss,
  };
}
