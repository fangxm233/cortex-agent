import { getSettings, rateLimitPolicyAccount } from '@core/settings.js';

const TYPE_THRESHOLDS: Record<string, number> = {
  five_hour: 0.90,
  seven_day: 0.95,
  seven_day_overage_included: 0.95,
};

export function thresholdFor(type: string, override: number | null): number {
  return override ?? TYPE_THRESHOLDS[type] ?? 0.90;
}

/** Labels identify model windows, but are display-only for account-wide windows. */
export function sameWindowIdentity(
  type: string, label: string | undefined, candidate: { type: string; label?: string },
): boolean {
  return candidate.type === type && (type !== 'model_scoped' || candidate.label === label);
}

export type PolicySource = 'account' | 'provider' | 'default';

export interface WindowPolicy {
  enabled: boolean;
  threshold: number | null;
  /** Set only on a five_hour window: where a running automatic turn stops. */
  stopThreshold: number | null;
  /** Where the policy came from: the account's own entry, the provider's, or the built-in default. */
  source: PolicySource;
}

/** Account window policy, provider window policy, legacy provider switch, then defaults. */
export function resolveProviderPolicy(
  provider: string, route: string | null | undefined, type: string, label?: string,
): WindowPolicy {
  const override = getSettings().providerRateLimits[provider];
  const matches = (candidate: { type: string; label?: string }) => sameWindowIdentity(type, label, candidate);
  const own = override?.accounts?.[rateLimitPolicyAccount(provider, route)]?.windows.find(matches);
  const window = own ?? override?.windows?.find(matches);
  if (window) {
    return {
      enabled: window.enabled, threshold: window.threshold ?? null, stopThreshold: window.stopThreshold ?? null,
      source: own ? 'account' : 'provider',
    };
  }
  if (typeof override?.enabled === 'boolean') {
    return { enabled: override.enabled, threshold: override.threshold ?? null, stopThreshold: null, source: 'provider' };
  }
  return { enabled: true, threshold: null, stopThreshold: null, source: 'default' };
}

/** The stop threshold in force: none while the window's switch is off. */
export function stopThresholdOf(policy: WindowPolicy): number | null {
  return policy.enabled ? policy.stopThreshold : null;
}

/** Where new automatic work stops being admitted: the soft threshold or the stop threshold,
 *  whichever is lower. A stopped turn has to find its window paused, or it could not resume.
 *  A window whose switch is off pauses nothing and stops nothing. */
export function pauseThreshold(type: string, policy: WindowPolicy): number | null {
  if (!policy.enabled) return null;
  const soft = thresholdFor(type, policy.threshold);
  return policy.stopThreshold === null ? soft : Math.min(soft, policy.stopThreshold);
}

export function isWeeklyQuotaWindow(window: { type: string }): boolean {
  return window.type === 'seven_day' || window.type === 'seven_day_overage_included' || window.type === 'model_scoped';
}

export function modelMatches(window: { type: string; label?: string }, model: string): boolean {
  if (window.type !== 'model_scoped' || !window.label) return true;
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `-${normalize(model)}-`.includes(`-${normalize(window.label)}-`);
}
