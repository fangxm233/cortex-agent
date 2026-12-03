// Recent quota readings per account window, kept in memory for the time-to-threshold estimate. Both
// sources feed it: the CLI's per-request windows and the usage poll. A window's history restarts
// when its reset moves (a new period). Losing it on restart only delays the estimate.
// A five-hour window is projected at its last hour's rate. A weekly window is projected at its
// average rate since the period began: an hour of work says little about a week with nights and
// idle days in it.
import { defaultQuotaRoute, epochMs, QUOTA_TYPES } from './quota-window-evidence.js';
import type { ProviderUsage } from './usage-store.js';

const KEEP_MS = 2 * 60 * 60 * 1000;
const FIT_MS = 60 * 60 * 1000;
const MIN_SPAN_MS = 10 * 60 * 1000;
const MAX_POINTS = 240;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Weekly windows, by length. */
const PERIOD_MS: Record<string, number> = {
  seven_day: WEEK_MS, seven_day_overage_included: WEEK_MS, model_scoped: WEEK_MS, codex_secondary: WEEK_MS,
};
/** A weekly average needs a full day in it, nights included. */
const MIN_PERIOD_ELAPSED_MS = 24 * 60 * 60 * 1000;

interface Point { at: number; utilization: number }
interface Series { resetsAt: number | null; points: Point[] }

export interface QuotaReadingInput {
  provider: string;
  route: string;
  type: string;
  label?: string;
  utilization: number;
  /** Epoch seconds or milliseconds. */
  resetsAt?: number | null;
  /** Epoch milliseconds. */
  observedAt: number;
}

const series = new Map<string, Series>();

function key(provider: string, route: string, type: string, label?: string): string {
  return JSON.stringify([provider, route, type, type === 'model_scoped' ? label ?? null : null]);
}

export function noteQuotaReading(input: QuotaReadingInput): void {
  if (!QUOTA_TYPES.has(input.type) || !Number.isFinite(input.utilization)) return;
  const id = key(input.provider, input.route, input.type, input.label);
  const reset = epochMs(input.resetsAt);
  const known = series.get(id);
  const current = known && (reset === null || known.resetsAt === reset) ? known : { resetsAt: reset, points: [] };
  const last = current.points.at(-1);
  if (last && input.observedAt <= last.at) return;
  current.points.push({ at: input.observedAt, utilization: input.utilization });
  const floor = input.observedAt - KEEP_MS;
  current.points = current.points.filter((point) => point.at >= floor).slice(-MAX_POINTS);
  series.set(id, current);
}

export function noteUsageReadings(rows: readonly ProviderUsage[]): void {
  for (const row of rows) {
    const observedAt = epochMs(row.observedAt);
    if (row.billing === 'api' || row.freshness !== 'live' || observedAt === null) continue;
    for (const window of row.windows) {
      if (typeof window.utilization !== 'number') continue;
      noteQuotaReading({
        provider: row.provider, route: row.route || defaultQuotaRoute(row.provider), type: window.type,
        ...(window.label ? { label: window.label } : {}), utilization: window.utilization, resetsAt: window.resetsAt, observedAt,
      });
    }
  }
}

/** The CLI reports every window it knows with each request. */
export function noteRateLimitReadings(
  windows: Record<string, { utilization?: number; resetsAt?: number } | undefined> | undefined,
  origin: { provider: string; mode?: string }, observedAt: number,
): void {
  if (!windows || !origin.mode) return;
  for (const [type, window] of Object.entries(windows)) {
    if (typeof window?.utilization !== 'number') continue;
    noteQuotaReading({ provider: origin.provider, route: origin.mode, type, utilization: window.utilization, resetsAt: window.resetsAt, observedAt });
  }
}

/** Least-squares slope of utilization per millisecond over the last hour; null without a usable
 *  trend (too few points, too short a span, or not rising). */
function slope(points: Point[], now: number): number | null {
  const recent = points.filter((point) => point.at >= now - FIT_MS);
  if (recent.length < 2 || recent.at(-1)!.at - recent[0].at < MIN_SPAN_MS) return null;
  const meanT = recent.reduce((sum, point) => sum + point.at, 0) / recent.length;
  const meanU = recent.reduce((sum, point) => sum + point.utilization, 0) / recent.length;
  const num = recent.reduce((sum, point) => sum + (point.at - meanT) * (point.utilization - meanU), 0);
  const den = recent.reduce((sum, point) => sum + (point.at - meanT) ** 2, 0);
  const value = den > 0 ? num / den : 0;
  return value > 0 ? value : null;
}

/** Utilization per millisecond since the weekly period began; null within its first day or
 *  without use yet. */
function periodRate(period: number, resetsAt: number | null, last: Point): number | null {
  if (resetsAt === null) return null;
  const elapsed = last.at - (resetsAt - period);
  if (elapsed < MIN_PERIOD_ELAPSED_MS || elapsed > period) return null;
  return last.utilization > 0 ? last.utilization / elapsed : null;
}

export type QuotaRateBasis = 'hour' | 'period';

export interface QuotaEta {
  /** Epoch seconds the window reaches `target` at its rate; null if it would not before reset. */
  at: number | null;
  /** Utilization per hour, measured over `basis`. */
  ratePerHour: number;
  /** The last hour (five-hour windows) or the weekly period so far. */
  basis: QuotaRateBasis;
}

/** When the window reaches `target` at its rate. Null without one; `at` null when the window
 *  resets first or is already past the target. */
export function quotaEta(
  provider: string, route: string, type: string, label: string | undefined, target: number, now = Date.now(),
): QuotaEta | null {
  const known = series.get(key(provider, route, type, label));
  const last = known?.points.at(-1);
  if (!known || !last) return null;
  const period = Object.hasOwn(PERIOD_MS, type) ? PERIOD_MS[type] : null;
  const basis: QuotaRateBasis = period === null ? 'hour' : 'period';
  const rate = period === null ? slope(known.points, now) : periodRate(period, known.resetsAt, last);
  if (rate === null) return null;
  const ratePerHour = rate * 3_600_000;
  if (last.utilization >= target) return { at: null, ratePerHour, basis };
  const at = last.at + (target - last.utilization) / rate;
  const beforeReset = known.resetsAt === null || at < known.resetsAt;
  return { at: beforeReset ? Math.round(at / 1000) : null, ratePerHour, basis };
}

export function _testResetQuotaReadings(): void {
  series.clear();
}
