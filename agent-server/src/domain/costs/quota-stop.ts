// The five-hour hard stop. While an account's five-hour window sits at or above its stopThreshold,
// automatic Claude turns on that account end at their next tool boundary. The server decides and
// writes QUOTA_STOP_FILE; the PostToolUse hook every Claude process carries
// (defaults/hooks/quota-stop.mjs) reads it and stops the turn. A stopped turn reports as
// rate-limited, so it resumes through the throttle's resume queue when the window resets.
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
import type { ProviderUsage } from './usage-store.js';

const PROVIDER = 'anthropic';
const WINDOW = 'five_hour';

export interface QuotaStopReading {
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
  throttleActive(route: string): boolean;
  /** Session ids whose live turn a person opened; defaults to the live run registry. */
  exemptKeys?(): string[];
  now?(): number;
  file?: string;
}

interface StopState {
  deps: QuotaStopDeps;
  file: string;
  now: () => number;
  readings: Map<string, QuotaStopReading>;
  routes: Record<string, QuotaStopEntry>;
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
    { status: 'allowed_warning', rateLimitType: WINDOW, utilization: entry.utilization, resetsAt: entry.resetsAt },
    { provider: PROVIDER, displayName: 'Anthropic', mode: route },
  ),
  throttleActive: (route) => isProviderRateLimited(PROVIDER, route),
};

/** Start with no stop: a state file left by an earlier server is removed. */
export async function initQuotaStop(deps: QuotaStopDeps = PRODUCTION_DEPS): Promise<void> {
  disposeQuotaStop();
  const state: StopState = {
    deps, file: deps.file ?? QUOTA_STOP_FILE, now: deps.now ?? Date.now, readings: new Map(), routes: {},
    written: null, timer: null, unsubscribe: () => {},
  };
  active = state;
  await rm(state.file, { force: true });
  state.unsubscribe = runRegistry.subscribe(() => { void refreshQuotaStop(); });
}

export function noteQuotaStopReading(reading: QuotaStopReading): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  const known = state.readings.get(reading.route);
  if (!known || reading.observedAt >= known.observedAt) state.readings.set(reading.route, reading);
  return refreshQuotaStop();
}

export function observeQuotaStopRateLimit(
  info: QuotaStopRateLimitInfo, origin: { provider: string; displayName?: string; mode?: string },
): void {
  const state = active;
  if (!state || origin.provider !== PROVIDER || !origin.mode) return;
  const window = info.unifiedWindows?.[WINDOW] ?? (info.rateLimitType === WINDOW ? info : undefined);
  const reading = windowReading(origin.mode, window, state.now());
  if (reading) void noteQuotaStopReading(reading);
}

export function observeQuotaStopUsage(rows: readonly ProviderUsage[]): void {
  for (const row of rows) {
    const observedAt = epochMs(row.observedAt);
    if (!liveAccountRow(row) || observedAt === null) continue;
    const window = row.windows.find((item) => item.type === WINDOW);
    const reading = windowReading(row.route || defaultQuotaRoute(row.provider), window, observedAt);
    if (reading) void noteQuotaStopReading(reading);
  }
}

function liveAccountRow(row: ProviderUsage): boolean {
  return row.provider === PROVIDER && row.billing !== 'api' && row.freshness === 'live';
}

function windowReading(route: string, window: WindowReading | undefined, observedAt: number): QuotaStopReading | null {
  const reset = epochMs(window?.resetsAt);
  const utilization = window?.utilization;
  if (reset === null || typeof utilization !== 'number' || !Number.isFinite(utilization)) return null;
  return { route, utilization, resetsAt: Math.floor(reset / 1000), observedAt };
}

export function refreshQuotaStop(): Promise<void> {
  const state = active;
  if (!state) return Promise.resolve();
  return mutations.run(() => evaluate(state)).catch((error) => log.warn(`Quota stop update failed: ${String(error)}`));
}

async function evaluate(state: StopState): Promise<void> {
  if (active !== state) return;
  const routes: Record<string, QuotaStopEntry> = {};
  for (const [route, entry] of candidates(state)) {
    if (await holds(state, route, entry)) routes[route] = entry;
  }
  if (active !== state) return;
  state.routes = routes;
  await publish(state);
  schedule(state);
}

/** A route a person released (a quota override) is not stopped while the release lasts. */
function candidates(state: StopState): Array<[string, QuotaStopEntry]> {
  const now = state.now();
  return [...state.readings.values()].flatMap((reading): Array<[string, QuotaStopEntry]> => {
    const entry = stopEntry(reading);
    const live = entry && entry.resetsAt * 1000 > now && !quotaOverrideFor(PROVIDER, reading.route);
    return live ? [[reading.route, entry]] : [];
  });
}

function stopEntry(reading: QuotaStopReading): QuotaStopEntry | null {
  const threshold = stopThresholdOf(resolveProviderPolicy(PROVIDER, reading.route, WINDOW));
  if (threshold === null || reading.utilization < threshold) return null;
  return { provider: PROVIDER, window: WINDOW, utilization: reading.utilization, threshold, resetsAt: reading.resetsAt };
}

/** A stop arms the route's throttle first, and re-arms it if it was cleared while the stop stands:
 *  a stopped turn resumes only through it. A person releases a stop with a quota override. */
async function holds(state: StopState, route: string, entry: QuotaStopEntry): Promise<boolean> {
  if (state.routes[route]?.resetsAt === entry.resetsAt && state.deps.throttleActive(route)) return true;
  try {
    await state.deps.activateThrottle(route, entry);
  } catch (error) {
    log.warn(`Quota stop for ${route} not armed: ${String(error)}`);
    return false;
  }
  const armed = state.deps.throttleActive(route);
  if (armed) log.info(`Quota stop: ${route} five-hour window at ${entry.utilization}, until ${entry.resetsAt}`);
  return armed;
}

async function publish(state: StopState): Promise<void> {
  const content = Object.keys(state.routes).length === 0
    ? null : JSON.stringify({ routes: state.routes, exempt: exemptKeys(state) });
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
  const resets = Object.values(state.routes).map((entry) => entry.resetsAt * 1000);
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

/** The routes stopped now, each with its stop entry. */
export function quotaStopRoutes(): Record<string, QuotaStopEntry> {
  const state = active;
  if (!state) return {};
  return Object.fromEntries(Object.entries(state.routes).filter(([, entry]) => entry.resetsAt * 1000 > state.now()));
}

/** Why a turn on `route` was stopped, while that route is stopped; null otherwise. */
export function quotaStopMessage(route: string | null | undefined): string | null {
  const state = active;
  const entry = state && route ? state.routes[route] : undefined;
  if (!state || !entry || entry.resetsAt * 1000 <= state.now()) return null;
  return `Quota stop: the ${route} five-hour window is at ${percent(entry.utilization)} `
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
