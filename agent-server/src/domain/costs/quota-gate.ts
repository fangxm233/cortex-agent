// One view of every account's quota gate, and the two things a person does to it: release an
// account's pause for a while, and take the release back. Admission itself stays in
// quota-admission (soft evidence, hard latch), rate-limit-throttle (warnings, outages, resume
// timing) and quota-stop (the five-hour stop); this reads them together.
import { createLogger } from '@core/log.js';
import { quotaAdmissionSnapshot, type HardQuotaBlock } from './quota-admission.js';
import { grantQuotaOverride, listQuotaOverrides, quotaOverrideFor, revokeQuotaOverride, type QuotaOverride } from './quota-overrides.js';
import { pauseThreshold, resolveProviderPolicy, sameWindowIdentity, stopThresholdOf, type PolicySource } from './quota-policy.js';
import { quotaEta, type QuotaRateBasis } from './quota-readings.js';
import { quotaStops, refreshQuotaStop, type QuotaStopEntry } from './quota-stop.js';
import { epochMs, type QuotaWindowEvidence } from './quota-window-evidence.js';
import {
  clearThrottle, getThrottleState, handleRateLimitEvent, type ClearThrottleResult, type ProviderThrottleState,
} from './rate-limit-throttle.js';
import { parseThrottleKey, throttleKey } from './throttle-key.js';

const log = createLogger('quota-gate');

/** Within this many points of the pause threshold a window reads as near. */
const NEAR_MARGIN = 0.05;
/** A rising window due at its pause threshold within this long reads as near. */
const NEAR_ETA_SEC = 30 * 60;
const FALLBACK_RELEASE_SEC = 5 * 60 * 60;

export type QuotaGateState = 'ok' | 'near' | 'paused' | 'stopping' | 'exhausted';
export type QuotaAccountState = QuotaGateState | 'released' | 'outage';

const RANK: Record<QuotaGateState, number> = { ok: 0, near: 1, paused: 2, stopping: 3, exhausted: 4 };

export interface QuotaGateWindow {
  type: string;
  label?: string;
  utilization: number | null;
  /** Epoch seconds. */
  resetsAt: number | null;
  /** Epoch milliseconds. */
  observedAt: number | null;
  pauseAt: number | null;
  stopAt: number | null;
  enabled: boolean;
  policySource: PolicySource;
  state: QuotaGateState;
  /** Epoch seconds the window's rate reaches each threshold before the reset; null otherwise. */
  pauseEta: number | null;
  stopEta: number | null;
  /** Utilization per hour; null without an estimate. */
  ratePerHour: number | null;
  /** What the rate is measured over: the last hour (five-hour windows) or the weekly period so far. */
  rateBasis: QuotaRateBasis | null;
}

export interface QuotaGateAccount {
  provider: string;
  /** Null for a provider-wide outage row. */
  route: string | null;
  key: string;
  state: QuotaAccountState;
  windows: QuotaGateWindow[];
  /** Epoch seconds a person's release lasts until; null without one. */
  releasedUntil: number | null;
  /** Epoch seconds the gate lifts by itself (the latest reset among the blocking windows). */
  blockedUntil: number | null;
}

interface AccountInputs {
  evidence: QuotaWindowEvidence[];
  hard: HardQuotaBlock | undefined;
  throttle: ProviderThrottleState | undefined;
  stop: QuotaStopEntry | undefined;
  override: QuotaOverride | null;
}

function nowSec(now: number): number {
  return Math.floor(now / 1000);
}

function resetSec(value: number | null | undefined): number | null {
  const ms = epochMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

function windowState(utilization: number | null, pauseAt: number | null, stopAt: number | null, eta: number | null, now: number): QuotaGateState {
  if (utilization === null) return 'ok';
  if (stopAt !== null && utilization >= stopAt) return 'stopping';
  if (pauseAt === null) return 'ok';
  if (utilization >= pauseAt) return 'paused';
  const soon = eta !== null && eta - nowSec(now) <= NEAR_ETA_SEC;
  return utilization >= pauseAt - NEAR_MARGIN || soon ? 'near' : 'ok';
}

function gateWindow(provider: string, route: string, item: { type: string; label?: string }, reading: QuotaWindowEvidence | undefined, now: number): QuotaGateWindow {
  const policy = resolveProviderPolicy(provider, route, item.type, item.label);
  const pauseAt = pauseThreshold(item.type, policy);
  const stopAt = item.type === 'five_hour' ? stopThresholdOf(policy) : null;
  const reset = resetSec(reading?.resetsAt);
  const current = reading && (reset === null || reset > nowSec(now)) ? reading.utilization : null;
  const pause = pauseAt === null ? null : quotaEta(provider, route, item.type, item.label, pauseAt, now);
  const stop = stopAt === null ? null : quotaEta(provider, route, item.type, item.label, stopAt, now);
  return {
    type: item.type, ...(item.label ? { label: item.label } : {}),
    utilization: current, resetsAt: reset, observedAt: reading?.observedAt ?? null,
    pauseAt, stopAt, enabled: policy.enabled, policySource: policy.source,
    state: windowState(current, pauseAt, stopAt, pause?.at ?? null, now),
    pauseEta: pause?.at ?? null, stopEta: stop?.at ?? null,
    ratePerHour: (pause ?? stop)?.ratePerHour ?? null, rateBasis: (pause ?? stop)?.basis ?? null,
  };
}

/** A throttle or hard window the evidence has no reading for still shows, as paused/exhausted. */
function extraWindows(inputs: AccountInputs, windows: QuotaGateWindow[]): QuotaGateWindow[] {
  const known = (item: { type: string; label?: string }) => windows.some((window) => sameWindowIdentity(item.type, item.label, window));
  const hard = (inputs.hard?.windows ?? []).filter((item) => !known(item));
  const soft = (inputs.throttle?.windows ?? []).filter((item) => !known(item) && !hard.some((h) => sameWindowIdentity(item.type, item.label, h)));
  const bare = (item: { type: string; label?: string; resetsAt: number | null }, state: QuotaGateState, utilization: number | null): QuotaGateWindow => ({
    type: item.type, ...(item.label ? { label: item.label } : {}), utilization, resetsAt: resetSec(item.resetsAt),
    observedAt: null, pauseAt: null, stopAt: null, enabled: true, policySource: 'default', state,
    pauseEta: null, stopEta: null, ratePerHour: null, rateBasis: null,
  });
  return [...hard.map((item) => bare(item, 'exhausted', 1)), ...soft.map((item) => bare(item, 'paused', item.utilization))];
}

function applyHard(windows: QuotaGateWindow[], hard: HardQuotaBlock | undefined): void {
  for (const window of windows) {
    if (hard?.windows.some((item) => sameWindowIdentity(window.type, window.label, item))) window.state = 'exhausted';
  }
}

function applyThrottle(windows: QuotaGateWindow[], throttle: ProviderThrottleState | undefined): void {
  for (const window of windows) {
    const armed = throttle?.windows.some((item) => sameWindowIdentity(window.type, window.label, item));
    if (armed && RANK[window.state] < RANK.paused) window.state = 'paused';
  }
}

function accountState(windows: QuotaGateWindow[], inputs: AccountInputs): QuotaAccountState {
  const worst = windows.reduce<QuotaGateState>((max, window) => RANK[window.state] > RANK[max] ? window.state : max, 'ok');
  const stopping = inputs.stop && !inputs.override ? 'stopping' : worst;
  const state = RANK[stopping as QuotaGateState] > RANK[worst] ? stopping as QuotaGateState : worst;
  if (inputs.override && (state === 'paused' || state === 'stopping')) return 'released';
  return state;
}

function blockedUntil(windows: QuotaGateWindow[]): number | null {
  const resets = windows.filter((window) => RANK[window.state] >= RANK.paused && window.resetsAt !== null).map((window) => window.resetsAt!);
  return resets.length ? Math.max(...resets) : null;
}

function buildAccount(provider: string, route: string, inputs: AccountInputs, now: number): QuotaGateAccount {
  const windows = inputs.evidence.map((item) => gateWindow(provider, route, item, item, now));
  windows.push(...extraWindows(inputs, windows));
  applyHard(windows, inputs.hard);
  applyThrottle(windows, inputs.throttle);
  return {
    provider, route, key: throttleKey(provider, route), state: accountState(windows, inputs), windows,
    releasedUntil: inputs.override?.until ?? null, blockedUntil: blockedUntil(windows),
  };
}

function accountKeys(evidence: QuotaWindowEvidence[], hard: HardQuotaBlock[], throttles: ProviderThrottleState[], overrides: QuotaOverride[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [
    ...evidence.map((item): [string, string] => [item.provider, item.route]),
    ...hard.map((item): [string, string] => [item.provider, item.route]),
    ...throttles.filter((item) => item.route).map((item): [string, string] => [item.provider, item.route!]),
    ...overrides.map((item): [string, string] => [item.provider, item.route]),
    ...quotaStops().map((stop): [string, string] => [stop.provider, stop.route]),
  ];
  return [...new Map(pairs.map((pair) => [JSON.stringify(pair), pair])).values()];
}

function outageAccounts(throttles: ProviderThrottleState[]): QuotaGateAccount[] {
  return throttles.filter((item) => !item.route).map((item) => ({
    provider: item.provider, route: null, key: item.provider, state: 'outage' as const, windows: [],
    releasedUntil: null, blockedUntil: Math.max(...item.windows.map((window) => Math.floor(window.resetsAt))),
  }));
}

/** Every account the gate knows of: those with readings, a throttle, a latch, a stop or a release. */
export function quotaGateAccounts(now = Date.now()): QuotaGateAccount[] {
  const { evidence, hardBlocks } = quotaAdmissionSnapshot();
  const throttles = getThrottleState().providers;
  const overrides = listQuotaOverrides();
  const stops = quotaStops();
  const accounts = accountKeys(evidence, hardBlocks, throttles, overrides).map(([provider, route]) => buildAccount(provider, route, {
    evidence: evidence.filter((item) => item.provider === provider && item.route === route),
    hard: hardBlocks.find((item) => item.provider === provider && item.route === route),
    throttle: throttles.find((item) => item.provider === provider && item.route === route),
    stop: stops.find((item) => item.provider === provider && item.route === route)?.entry,
    override: overrides.find((item) => item.provider === provider && item.route === route) ?? null,
  }, now));
  return [...outageAccounts(throttles), ...accounts].sort((a, b) => a.key.localeCompare(b.key));
}

function defaultReleaseUntil(account: QuotaGateAccount | undefined, now: number): number {
  if (account?.blockedUntil && account.blockedUntil > nowSec(now)) return account.blockedUntil;
  return nowSec(now) + FALLBACK_RELEASE_SEC;
}

export interface QuotaReleaseResult {
  override: QuotaOverride | null;
  cleared: ClearThrottleResult;
}

/** Release an account until `until` (epoch seconds), or until its blocking windows reset. Its held
 *  work is dispatched through the ordinary resume path. Without a route, clears a provider outage. */
export async function releaseQuota(provider: string, route: string | null, until?: number | null, now = Date.now()): Promise<QuotaReleaseResult> {
  if (!route) return { override: null, cleared: await clearThrottle(provider) };
  const account = quotaGateAccounts(now).find((item) => item.provider === provider && item.route === route);
  const override = await grantQuotaOverride(provider, route, until ?? defaultReleaseUntil(account, now));
  const cleared = await clearThrottle(throttleKey(provider, route));
  await refreshQuotaStop();
  return { override, cleared };
}

/** A notice button or an older client names a throttle row by key: `provider::route` releases that
 *  account, a bare provider clears its outage, nothing clears every outage and releases nothing. */
export async function releaseQuotaByKey(key: string | null): Promise<ClearThrottleResult> {
  if (!key) return clearThrottle(null);
  const { provider, route } = parseThrottleKey(key);
  return (await releaseQuota(provider, route)).cleared;
}

/** End a release now. Windows still past their threshold pause again at once. */
export async function restoreQuota(provider: string, route: string): Promise<boolean> {
  const revoked = await revokeQuotaOverride(provider, route);
  if (!revoked) return false;
  await rearmThrottle(provider, route);
  await refreshQuotaStop();
  return true;
}

async function rearmThrottle(provider: string, route: string): Promise<void> {
  const { evidence } = quotaAdmissionSnapshot();
  const now = Date.now();
  for (const item of evidence.filter((entry) => entry.provider === provider && entry.route === route)) {
    const reset = resetSec(item.resetsAt);
    const threshold = pauseThreshold(item.type, resolveProviderPolicy(provider, route, item.type, item.label));
    if (reset === null || reset <= nowSec(now) || threshold === null || item.utilization < threshold) continue;
    await handleRateLimitEvent({
      status: 'allowed_warning', rateLimitType: item.type, ...(item.label ? { rateLimitLabel: item.label } : {}),
      utilization: item.utilization, resetsAt: reset,
    }, { provider, displayName: provider === 'anthropic' ? 'Anthropic' : provider, mode: route })
      .catch((error) => log.warn(`Throttle re-arm failed for ${provider}::${route}: ${String(error)}`));
  }
}

export { quotaOverrideFor };
