import { createLogger } from '@core/log.js';
import { resolveProviderPolicy, thresholdFor } from './quota-policy.js';
import { defaultQuotaRoute, epochMs, type QuotaWindowEvidence } from './quota-window-evidence.js';
import type { ProviderUsage } from './usage-store.js';

const log = createLogger('quota-evidence');
type Status = 'policy-disabled' | 'reset-elapsed' | 'above-threshold' | 'below-threshold';
type Phase = 'pending' | 'durable';
interface Prior { fingerprint: string; policy: string }
export interface QuotaEvidenceAuditEntry {
  phase: Phase;
  provider: string;
  route: string;
  type: string;
  label?: string;
  source: QuotaWindowEvidence['source'];
  freshness: string;
  observedAt: number;
  utilization: number;
  resetsAt: number | null;
  threshold: number;
  enabled: boolean;
  status: Status;
  reason: string;
}

function status(item: QuotaWindowEvidence, threshold: number, enabled: boolean, now: number): Status {
  if (!enabled) return 'policy-disabled';
  const reset = epochMs(item.resetsAt);
  if (reset !== null && reset <= now) return 'reset-elapsed';
  return item.utilization >= threshold ? 'above-threshold' : 'below-threshold';
}

function reason(phase: Phase, prior: Prior | undefined, policy: string, verdict: Status): string {
  if (phase === 'pending') return 'awaiting-durable-evidence';
  if (prior && prior.policy !== policy) return 'soft-policy-change';
  return { 'policy-disabled': 'soft-policy-disabled', 'reset-elapsed': 'known-reset',
    'above-threshold': 'last-known-exceeds-threshold', 'below-threshold': 'last-known-below-threshold' }[verdict];
}

function entry(item: QuotaWindowEvidence, rows: readonly ProviderUsage[], now: number, phase: Phase): QuotaEvidenceAuditEntry {
  const policy = resolveProviderPolicy(item.provider, item.route, item.type, item.label);
  const threshold = thresholdFor(item.type, policy.threshold);
  const row = rows.find(row => row.provider === item.provider && (row.route || defaultQuotaRoute(row.provider)) === item.route);
  return { phase, provider: item.provider, route: item.route, type: item.type, label: item.label,
    source: item.source, freshness: row?.freshness ?? 'missing', observedAt: item.observedAt,
    utilization: item.utilization, resetsAt: item.resetsAt, threshold, enabled: policy.enabled,
    status: status(item, threshold, policy.enabled, now), reason: '' };
}

/** Window evidence only, never a claim of overall admission or provider acceptance. */
export class QuotaEvidenceAudit {
  private readonly seen = new Map<string, Prior>();
  constructor(private readonly emit: (event: QuotaEvidenceAuditEntry) => void = fields => log.info('Window evidence', fields)) {}

  record(evidence: readonly QuotaWindowEvidence[], rows: readonly ProviderUsage[], now: number, phase: Phase = 'durable'): void {
    for (const item of evidence) this.recordOne(entry(item, rows, now, phase));
  }

  private recordOne(fields: QuotaEvidenceAuditEntry): void {
    const id = JSON.stringify([fields.phase, fields.provider, fields.route, fields.type,
      fields.type === 'model_scoped' ? fields.label : null]);
    const { observedAt, reason: ignored, ...stable } = fields;
    const fingerprint = JSON.stringify(stable);
    const prior = this.seen.get(id);
    if (prior?.fingerprint === fingerprint) return;
    const policy = JSON.stringify([fields.enabled, fields.threshold]);
    fields.reason = reason(fields.phase, prior, policy, fields.status);
    this.seen.set(id, { fingerprint, policy });
    this.emit(fields);
  }
}
