import type { SessionCacheHeat, SessionCacheMiss, SessionCacheRequest } from '@cortex-agent/ui-contract';
import { fmt, type Vocab } from '@/i18n';
import { clockOrDate, timeAgo, type TimeLang } from '@/i18n/time-format';

/** warm: the next message reads the cache; cooling: it expires within minutes and nothing will
 *  refresh it; cold: the next message rewrites the whole context — the cache expired, or a message
 *  sent now would not read it (another account, model or prompt prefix). */
export type CacheHeatLevel = 'warm' | 'cooling' | 'cold';

export interface CacheHeatState {
  level: CacheHeatLevel;
  /** A turn is using the cache right now. */
  inUse: boolean;
  /** Minutes until expiry, when only the countdown keeps it warm. */
  minutesLeft: number | null;
  /** When keep-warm stops holding it (epoch ms), while that is still ahead. */
  keptUntil: number | null;
  /** Why a message sent now would not read the still-live cache. */
  miss: SessionCacheMiss | null;
  /** What the latest request to touch the cache read and wrote. */
  lastRequest: SessionCacheRequest | null;
}

const COOLING_MS = 10 * 60_000;

function base(heat: SessionCacheHeat): Pick<CacheHeatState, 'lastRequest' | 'miss'> {
  return { lastRequest: heat.lastRequest ?? null, miss: null };
}

/** Keep-warm holds the cache when its next read lands before the cache expires. An older server
 *  sends no next read; its horizon alone then decides. */
function keptUntil(heat: SessionCacheHeat, expires: number, now: number): number | null {
  const kept = heat.keepWarmUntil ? Date.parse(heat.keepWarmUntil) : Number.NaN;
  if (!(kept > now)) return null;
  if (heat.nextRefreshAt === undefined) return kept;
  const next = heat.nextRefreshAt ? Date.parse(heat.nextRefreshAt) : Number.NaN;
  return next <= expires ? kept : null;
}

/** Null when the session has no cache clock (not a Claude subscription session, or no turn yet). */
export function cacheHeatState(heat: SessionCacheHeat | null, now: number, running: boolean): CacheHeatState | null {
  if (!heat) return null;
  if (running) return { ...base(heat), level: 'warm', inUse: true, minutesLeft: null, keptUntil: null };
  const expires = Date.parse(heat.expiresAt);
  const left = expires - now;
  if (!(left > 0)) return { ...base(heat), level: 'cold', inUse: false, minutesLeft: null, keptUntil: null };
  if (heat.miss) return { ...base(heat), miss: heat.miss, level: 'cold', inUse: false, minutesLeft: null, keptUntil: null };
  const kept = keptUntil(heat, expires, now);
  if (kept !== null) return { ...base(heat), level: 'warm', inUse: false, minutesLeft: null, keptUntil: kept };
  return {
    ...base(heat), level: left <= COOLING_MS ? 'cooling' : 'warm', inUse: false,
    minutesLeft: Math.ceil(left / 60_000), keptUntil: null,
  };
}

const MISS_REASON: Record<SessionCacheMiss, (L: Vocab) => string> = {
  account: (L) => L.chatCacheMissAccount,
  model: (L) => L.chatCacheMissModel,
  prefix: (L) => L.chatCacheMissPrefix,
  quota: (L) => L.chatCacheMissQuota,
};

export function cacheHeatLabel(state: CacheHeatState, L: Vocab, lang: TimeLang, now: number): string {
  if (state.inUse) return L.chatCacheInUse;
  if (state.level === 'cold') return state.miss ? fmt(L.chatCacheColdBecause, { reason: MISS_REASON[state.miss](L) }) : L.chatCacheCold;
  if (state.keptUntil !== null) return fmt(L.chatCacheKept, { time: clockOrDate(state.keptUntil, now, lang) });
  return fmt(state.level === 'cooling' ? L.chatCacheCooling : L.chatCacheWarm, { n: state.minutesLeft ?? 0 });
}

function tokens(n: number): string {
  if (n < 1000) return String(n);
  return `${Number((n / 1000).toFixed(n < 10_000 ? 1 : 0))}k`;
}

/** `Hit 99% · read 234k / write 1.2k · keep-warm · 3m ago`; null without a request on record. */
export function cacheRequestLabel(request: SessionCacheRequest | null, L: Vocab, lang: TimeLang, now: number): string | null {
  if (!request) return null;
  const total = request.readTokens + request.writeTokens + request.inputTokens;
  if (total <= 0) return null;
  return fmt(L.chatCacheRequest, {
    pct: Math.floor((100 * request.readTokens) / total),
    read: tokens(request.readTokens), write: tokens(request.writeTokens),
    source: request.source === 'refresh' ? L.chatCacheSourceRefresh : L.chatCacheSourceTurn,
    ago: timeAgo(request.at, now, lang),
  });
}
