// The five-hour hard stop. While an account's five-hour window sits at or above its stopThreshold,
// automatic turns on that account end at their next tool boundary. Each provider with a stop names
// the window it reads (Anthropic `five_hour`, Codex `codex_primary`). For Claude the server writes
// QUOTA_STOP_FILE and the PostToolUse hook every Claude process carries (defaults/hooks/quota-stop.mjs)
// reads it; PI runs in this process and asks `quotaStopFor` at each turn boundary. A stopped turn
// reports as rate-limited, so it resumes through the throttle's resume queue when the window resets.
import { rm } from 'node:fs/promises';
import { AsyncMutex } from '@core/async-mutex.js';
import { atomicWrite } from '@core/atomic-write.js';
import { createLogger } from '@core/log.js';
import { QUOTA_STOP_FILE } from '@core/paths.js';
import { runRegistry, type RunningExecution } from '@core/run-registry.js';
import { resolveProviderPolicy, stopThresholdOf } from './quota-policy.js';
import { quotaOverrideFor } from './quota-overrides.js';
import { defaultQuotaRoute, epochMs } from './quota-window-evidence.js';
import { handleRateLimitEvent, isProviderRateLimited } from './rate-limit-throttle.js';
import { parseThrottleKey, throttleKey } from './throttle-key.js';
import type { ProviderUsage } from './usage-store.js';

/** The provider whose stops the hook file carries. */
const CLAUDE_PROVIDER = 'anthropic';
/** The window each provider's stop reads. */
const STOP_WINDOWS: Record<string, string> = { anthropic: 'five_hour', 'openai-codex': 'codex_primary' };
const DISPLAY_NAMES: Record<string, string> = { anthropic: 'Anthropic', 'openai-codex': 'OpenAI Codex' };
/** How a stop message names the window, as the usage page does. */
const WINDOW_NAMES: Record<string, string> = { five_hour: 'five-hour', codex_primary: 'primary' };
/** Too close to the reset, a stop would outlive its reason (the hook keeps the same margin). */
const RESET_MARGIN_MS = 60_000;

/** The window a provider's stop threshold applies to; null when the provider has no stop. */
export function stopWindowOf(provider: string): string | null {
  return STOP_WINDOWS[provider] ?? null;
}

export interface QuotaStopReading {
  provider: string;
  route: string;
  utilization: number;
  /** Epoch seconds. */
  resetsAt: number;
  /** Epoch milliseconds. */
  observedAt: number;
}

export interface QuotaStopEntry {
  provider: string;
  window: string;
  utilization: number;
  threshold: number;
  /** Epoch seconds. */
  resetsAt: number;
}

export interface QuotaStopDeps {
  /** Arm the route's throttle: a stopped turn resumes only through it. */
  activateThrottle(route: string, entry: QuotaStopEntry): Promise<void>;
  throttleActive(provider: string, route: string): boolean;
  /** Session ids whose live turn a person opened; defaults to the live run registry. */
  exemptKeys?(): string[];
  now?(): number;
  file?: string;
}

interface StopState {
  deps: QuotaStopDeps;
  file: string;
  now: () => number;
  /** Keyed by `throttleKey(provider, route)`, like the stops. */
  readings: Map<string, QuotaStopReading>;
  stops: Record<string, QuotaStopEntry>;
  written: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribe: () => void;
}

interface WindowReading {
  utilization?: number;
  resetsAt?: number | null;
}

/** The slice of a CLI `rate_limit_info` this reads: every request carries the live five-hour
 *  utilization under `unifiedWindows`. */
export interface QuotaStopRateLimitInfo extends WindowReading {
  status?: string;
  rateLimitType?: string;
  unifiedWindows?: Record<string, WindowReading | undefined>;
}

const log = createLogger('quota-stop');
const mutations = new AsyncMutex();
let active: StopState | null = null;

const PRODUCTION_DEPS: QuotaStopDeps = {
  activateThrottle: (route, entry) => handleRateLimitEvent(
    { status: 'allowed_warning', rateLimitType: entry.window, utilization: entry.utilization, resetsAt: entry.resetsAt },
    { provider: entry.provider, displayName: DISPLAY_NAMES[entry.provider] ?? entry.provider, mode: route },
  ),
  throttleActive: (provider, route) => isProviderRateLimited(provider, route),
};

/** Start with no stop: a state file left by an earlier server is removed. */
export async function initQuotaStop(deps: QuotaStopDeps = PRODUCTION_DEPS): Promise<void> {
  disposeQuotaStop();
  const state: StopState = {
    deps, file: deps.file ?? QUOTA_STOP_FILE, now: deps.now ?? Date.now, readings: new Map(), stops: {},
    written: null, timer: null, unsubscribe: () => {},
  };
  active = state;
  await rm(state.file, { force: true });
  state.unsubscribe = runRegistry.subscribe(() => { void refreshQuotaStop(); });
}

export function noteQuotaStopReading(reading: QuotaStopReading): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  const key = throttleKey(reading.provider, reading.route);
  const known = state.readings.get(key);
  if (!known || reading.observedAt >= known.observedAt) state.readings.set(key, reading);
  return refreshQuotaStop();
}

/** Claude's per-request `rate_limit_info`, or one window of a PI quota reading. */
export function observeQuotaStopRateLimit(
  info: QuotaStopRateLimitInfo, origin: { provider: string; displayName?: string; mode?: string },
): void {
  const state = active;
  const type = stopWindowOf(origin.provider);
  if (!state || !type || !origin.mode) return;
  const window = info.unifiedWindows?.[type] ?? (info.rateLimitType === type ? info : undefined);
  const reading = windowReading(origin.provider, origin.mode, window, state.now());
  if (reading) void noteQuotaStopReading(reading);
}

export function observeQuotaStopUsage(rows: readonly ProviderUsage[]): void {
  for (const row of rows) {
    const type = stopWindowOf(row.provider);
    const observedAt = epochMs(row.observedAt);
    if (!type || !liveAccountRow(row) || observedAt === null) continue;
    const window = row.windows.find((item) => item.type === type);
    const reading = windowReading(row.provider, row.route || defaultQuotaRoute(row.provider), window, observedAt);
    if (reading) void noteQuotaStopReading(reading);
  }
}

function liveAccountRow(row: ProviderUsage): boolean {
  return row.billing !== 'api' && row.freshness === 'live';
}

function windowReading(
  provider: string, route: string, window: WindowReading | undefined, observedAt: number,
): QuotaStopReading | null {
  const reset = epochMs(window?.resetsAt);
  const utilization = window?.utilization;
  if (reset === null || typeof utilization !== 'number' || !Number.isFinite(utilization)) return null;
  return { provider, route, utilization, resetsAt: Math.floor(reset / 1000), observedAt };
}

export function refreshQuotaStop(): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  return mutations.run(() => evaluate(state)).catch((error) => log.warn(`Quota stop update failed: ${String(error)}`));
}

async function evaluate(state: StopState): Promise<void> {
  if (active !== state) return;
  const stops: Record<string, QuotaStopEntry> = {};
  for (const [key, reading, entry] of candidates(state)) {
    if (await holds(state, key, reading.route, entry)) stops[key] = entry;
  }
  if (active !== state) return;
  state.stops = stops;
  await publish(state);
  schedule(state);
}

/** A route a person released (a quota override) is not stopped while the release lasts. */
function candidates(state: StopState): Array<[string, QuotaStopReading, QuotaStopEntry]> {
  const now = state.now();
  return [...state.readings].flatMap(([key, reading]): Array<[string, QuotaStopReading, QuotaStopEntry]> => {
    const entry = stopEntry(reading);
    const live = entry && entry.resetsAt * 1000 > now && !quotaOverrideFor(reading.provider, reading.route);
    return live ? [[key, reading, entry]] : [];
  });
}

function stopEntry(reading: QuotaStopReading): QuotaStopEntry | null {
  const window = stopWindowOf(reading.provider);
  if (!window) return null;
  const threshold = stopThresholdOf(resolveProviderPolicy(reading.provider, reading.route, window));
  if (threshold === null || reading.utilization < threshold) return null;
  return { provider: reading.provider, window, utilization: reading.utilization, threshold, resetsAt: reading.resetsAt };
}

/** A stop arms the route's throttle first, and re-arms it if it was cleared while the stop stands:
 *  a stopped turn resumes only through it. A person releases a stop with a quota override. */
async function holds(state: StopState, key: string, route: string, entry: QuotaStopEntry): Promise<boolean> {
  if (state.stops[key]?.resetsAt === entry.resetsAt && state.deps.throttleActive(entry.provider, route)) return true;
  try {
    await state.deps.activateThrottle(route, entry);
  } catch (error) {
    log.warn(`Quota stop for ${key} not armed: ${String(error)}`);
    return false;
  }
  const armed = state.deps.throttleActive(entry.provider, route);
  if (armed) log.info(`Quota stop: ${key} ${entry.window} window at ${entry.utilization}, until ${entry.resetsAt}`);
  return armed;
}

/** The hook file carries Claude's stops only, keyed by bare route as the hook reads them. */
async function publish(state: StopState): Promise<void> {
  const routes = Object.fromEntries(stopList(state)
    .filter((stop) => stop.provider === CLAUDE_PROVIDER).map((stop) => [stop.route, stop.entry]));
  const content = Object.keys(routes).length === 0 ? null : JSON.stringify({ routes, exempt: exemptKeys(state) });
  if (content === state.written) return;
  if (content === null) await rm(state.file, { force: true });
  else await atomicWrite(state.file, content);
  if (content === null) log.info('Quota stop cleared');
  state.written = content;
}

function exemptKeys(state: StopState): string[] {
  const keys = state.deps.exemptKeys?.() ?? personRunKeys(runRegistry.getAll());
  return [...new Set(keys)].sort();
}

function schedule(state: StopState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const resets = Object.values(state.stops).map((entry) => entry.resetsAt * 1000);
  if (resets.length === 0) return;
  const delay = Math.min(Math.max(Math.min(...resets) - state.now(), 0), 2_147_483_647);
  state.timer = setTimeout(() => { void refreshQuotaStop(); }, delay);
  state.timer.unref?.();
}

/** The session ids a stop must spare: every live run a person opened, and the subagent children
 *  of a session whose live turn a person opened. */
export function personRunKeys(entries: readonly RunningExecution[]): string[] {
  const people = new Set(entries.filter((entry) => !entry.subagent && entry.quotaPurpose === 'human')
    .map((entry) => entry.trackSessionId).filter((id): id is string => !!id));
  const spared = entries.filter((entry) => (entry.subagent
    ? !!entry.ownerSessionId && people.has(entry.ownerSessionId)
    : entry.quotaPurpose === 'human'));
  const keys = spared.flatMap((entry) => [entry.trackSessionId, entry.backendSessionId]);
  return [...new Set(keys.filter((key): key is string => !!key))].sort();
}

export interface QuotaStop {
  provider: string;
  route: string;
  entry: QuotaStopEntry;
}

function stopList(state: StopState): QuotaStop[] {
  return Object.entries(state.stops).map(([key, entry]) => ({ ...parseThrottleKey(key), entry }))
    .filter((stop): stop is QuotaStop => !!stop.route);
}

/** The accounts stopped now, each with its stop entry. */
export function quotaStops(): QuotaStop[] {
  const state = active;
  if (!state) return [];
  return stopList(state).filter((stop) => stop.entry.resetsAt * 1000 > state.now());
}

function liveEntry(provider: string, route: string | null | undefined): QuotaStopEntry | null {
  const state = active;
  const entry = state && route ? state.stops[throttleKey(provider, route)] : undefined;
  return state && entry && entry.resetsAt * 1000 > state.now() ? entry : null;
}

/** Why a turn on the account was stopped, while that account is stopped; null otherwise. */
export function quotaStopMessage(provider: string, route: string | null | undefined): string | null {
  const entry = liveEntry(provider, route);
  return entry ? stopText(route!, entry) : null;
}

/** Whether a turn running in this process should stop now, and why: the in-process twin of the
 *  hook's check. A turn a person opened (any of `sessionKeys` exempt) runs on, and so does any turn
 *  within a minute of the reset. */
export function quotaStopFor(
  provider: string, route: string | null | undefined, sessionKeys: ReadonlyArray<string | null | undefined>,
): string | null {
  const state = active;
  const entry = liveEntry(provider, route);
  if (!state || !entry || entry.resetsAt * 1000 - RESET_MARGIN_MS <= state.now()) return null;
  const exempt = new Set(exemptKeys(state));
  return sessionKeys.some((key) => !!key && exempt.has(key)) ? null : stopText(route!, entry);
}

function stopText(route: string, entry: QuotaStopEntry): string {
  return `Quota stop: the ${route} ${WINDOW_NAMES[entry.window] ?? entry.window} window is at ${percent(entry.utilization)} `
    + `(stop threshold ${percent(entry.threshold)}); this turn resumes after the window resets.`;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** Await queued updates; for shutdown and tests. */
export async function flushQuotaStop(): Promise<void> {
  await mutations.run(() => undefined);
}

export function disposeQuotaStop(): void {
  if (!active) return;
  if (active.timer) clearTimeout(active.timer);
  active.unsubscribe();
  active = null;
}
