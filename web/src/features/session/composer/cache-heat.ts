import type { SessionCacheHeat } from '@cortex-agent/ui-contract';
import { fmt, type Vocab } from '@/i18n';
import { clockOrDate, type TimeLang } from '@/i18n/time-format';

/** warm: the next message reads the cache; cooling: it expires within minutes and nothing will
 *  refresh it; cold: the next message rewrites the whole context. */
export type CacheHeatLevel = 'warm' | 'cooling' | 'cold';

export interface CacheHeatState {
  level: CacheHeatLevel;
  /** A turn is using the cache right now. */
  inUse: boolean;
  /** Minutes until expiry, when only the countdown keeps it warm. */
  minutesLeft: number | null;
  /** Keep-warm horizon (epoch ms) while it is still ahead. */
  keptUntil: number | null;
}

const COOLING_MS = 10 * 60_000;
const COLD: CacheHeatState = { level: 'cold', inUse: false, minutesLeft: null, keptUntil: null };
const IN_USE: CacheHeatState = { level: 'warm', inUse: true, minutesLeft: null, keptUntil: null };

/** Null when the session has no cache clock (not a Claude subscription session, or no turn yet). */
export function cacheHeatState(heat: SessionCacheHeat | null, now: number, running: boolean): CacheHeatState | null {
  if (!heat) return null;
  if (running) return IN_USE;
  const left = Date.parse(heat.expiresAt) - now;
  if (!(left > 0)) return COLD;
  const kept = heat.keepWarmUntil ? Date.parse(heat.keepWarmUntil) : Number.NaN;
  if (kept > now) return { level: 'warm', inUse: false, minutesLeft: null, keptUntil: kept };
  return { level: left <= COOLING_MS ? 'cooling' : 'warm', inUse: false, minutesLeft: Math.ceil(left / 60_000), keptUntil: null };
}

export function cacheHeatLabel(state: CacheHeatState, L: Vocab, lang: TimeLang, now: number): string {
  if (state.inUse) return L.chatCacheInUse;
  if (state.level === 'cold') return L.chatCacheCold;
  if (state.keptUntil !== null) return fmt(L.chatCacheKept, { time: clockOrDate(state.keptUntil, now, lang) });
  return fmt(state.level === 'cooling' ? L.chatCacheCooling : L.chatCacheWarm, { n: state.minutesLeft ?? 0 });
}
