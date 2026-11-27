import { SUBSCRIPTION_CONNECTION } from '@core/connections-file.js';
import type { ProviderUsage, UsageWindow } from './usage-store.js';

export const QUOTA_TYPES = new Set([
  'five_hour', 'seven_day', 'seven_day_overage_included', 'model_scoped', 'codex_primary', 'codex_secondary',
]);

/** A last-known measurement, not the freshness of the most recent collection attempt. */
export interface QuotaWindowEvidence extends UsageWindow {
  provider: string;
  route: string;
  utilization: number;
  /** Measurement time, epoch milliseconds. Reset remains epoch seconds. */
  observedAt: number;
  source: 'live' | 'legacy-stale';
}

export function epochMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

export function defaultQuotaRoute(provider: string): string {
  return provider === 'anthropic' ? SUBSCRIPTION_CONNECTION : provider;
}

function identity(item: QuotaWindowEvidence): string {
  return JSON.stringify([item.provider, item.route, item.type, item.type === 'model_scoped' ? item.label ?? null : null]);
}

function fromRow(row: ProviderUsage, source: QuotaWindowEvidence['source']): QuotaWindowEvidence[] {
  const observedAt = epochMs(row.observedAt);
  if (row.billing === 'api' || !observedAt) return [];
  return row.windows.filter(validWindow).map(window => ({
    ...window, utilization: window.utilization!, provider: row.provider,
    route: row.route || defaultQuotaRoute(row.provider), observedAt, source,
  }));
}

function validWindow(window: UsageWindow): boolean {
  return QUOTA_TYPES.has(window.type) && typeof window.utilization === 'number'
    && Number.isFinite(window.utilization) && window.utilization >= 0;
}

function conservativeSeed(old: QuotaWindowEvidence | undefined, next: QuotaWindowEvidence, now: number): boolean {
  if (!old) return true;
  if (next.observedAt < old.observedAt) return false;
  const reset = epochMs(old.resetsAt);
  if (reset !== null && reset <= now) return true;
  return next.resetsAt === old.resetsAt && next.utilization >= old.utilization;
}

/** Legacy stale snapshots may seed or strengthen evidence, never release an active window. */
export function quotaObservations(
  records: readonly ProviderUsage[], existing: readonly QuotaWindowEvidence[], bootstrap: boolean, now: number,
): QuotaWindowEvidence[] {
  const known = new Map(existing.map(item => [identity(item), item]));
  return records.flatMap(row => {
    if (row.freshness === 'live') return fromRow(row, 'live');
    if (!bootstrap || row.freshness !== 'stale') return [];
    return fromRow(row, 'legacy-stale').filter(item => conservativeSeed(known.get(identity(item)), item, now));
  });
}

function reconcile(old: QuotaWindowEvidence, next: QuotaWindowEvidence): QuotaWindowEvidence {
  if (next.observedAt > old.observedAt) return next;
  if (next.observedAt < old.observedAt) return old;
  // Same-second conflicts may strengthen a pause, never prove recovery or move its reset.
  return next.utilization > old.utilization ? { ...old, utilization: next.utilization } : old;
}

export function mergeQuotaEvidence(
  existing: readonly QuotaWindowEvidence[], observations: readonly QuotaWindowEvidence[],
): QuotaWindowEvidence[] {
  const merged = new Map(existing.map(item => [identity(item), item]));
  for (const item of observations) {
    const old = merged.get(identity(item));
    merged.set(identity(item), old ? reconcile(old, item) : item);
  }
  return structuredClone([...merged.values()]);
}

/** Pending reductions cannot replace durable evidence until the write succeeds. */
export function blockingQuotaEvidence(
  durable: readonly QuotaWindowEvidence[], pending: Iterable<QuotaWindowEvidence>,
): QuotaWindowEvidence[] {
  return [...durable, ...pending];
}
