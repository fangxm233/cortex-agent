import { AsyncMutex } from '@core/async-mutex.js';
import { createLogger } from '@core/log.js';
import { SUBSCRIPTION_CONNECTION } from '@core/connections-file.js';
import { providerStateRepo } from '@store/provider-state-repo.js';
import type { EngineSelection } from '../agents/engine-selection.js';
import { routeName } from '../connections/index.js';
import type { ProviderUsage, UsageWindow } from './usage-store.js';
import { isWeeklyQuotaWindow, modelMatches, resolveProviderPolicy, sameWindowIdentity, thresholdFor } from './quota-policy.js';

export interface QuotaPause {
  kind: 'soft' | 'hard';
  provider: string;
  route: string;
  /** Resets are epoch seconds; null means the provider supplied no reset. */
  windows: Array<{ type: string; label?: string; resetsAt: number | null }>;
}

export type HardQuotaWindow = QuotaPause['windows'][number] & {
  /** Rejection observation, epoch milliseconds (not persistence time). */
  observedAt: number;
};

export interface HardQuotaBlock {
  provider: string;
  route: string;
  windows: HardQuotaWindow[];
}

export interface QuotaAdmissionPersistence {
  load(): Promise<HardQuotaBlock[]>;
  save(blocks: HardQuotaBlock[]): Promise<void>;
}

export interface QuotaAdmissionOptions {
  persistence?: QuotaAdmissionPersistence;
  loadUsage?: () => Promise<ProviderUsage[]>;
  /** Wake the existing rate-limit.changed consumers; does not dispatch work itself. */
  onChange?: () => void;
  now?: () => number;
}

export interface QuotaRejection {
  status?: string;
  utilization?: number;
  rateLimitType?: string;
  rateLimitLabel?: string;
  resetsAt?: number | null;
  /** Source observation time, epoch seconds or milliseconds. */
  observedAt?: number | null;
}

export interface QuotaSource {
  provider: string;
  mode?: string;
  displayName?: string;
  observedAt?: number | null;
}

interface AdmissionState {
  persistence: QuotaAdmissionPersistence;
  now: () => number;
  onChange?: () => void;
  blocks: HardQuotaBlock[];
  /** Immediate fail-closed observations, retained until a durable write includes them. */
  observed: Set<HardQuotaBlock>;
  usage: Map<string, ProviderUsage>;
  timer: ReturnType<typeof setTimeout> | null;
}

const QUOTA_TYPES = new Set([
  'five_hour', 'seven_day', 'seven_day_overage_included', 'model_scoped', 'codex_primary', 'codex_secondary',
]);
const log = createLogger('quota-admission');
const mutations = new AsyncMutex();
let active: AdmissionState | null = null;

/** Legacy usage rows use the provider's default subscription login. */
function defaultRoute(provider: string): string {
  return provider === 'anthropic' ? SUBSCRIPTION_CONNECTION : provider;
}

function epochMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

function key(provider: string, route: string): string {
  return JSON.stringify([provider, route]);
}

function readingTime(row: ProviderUsage): number {
  return epochMs(row.observedAt) ?? 0;
}

function usageKey(row: ProviderUsage): string {
  return key(row.provider, row.route || defaultRoute(row.provider));
}

function validRecovery(row: ProviderUsage, window: HardQuotaWindow): boolean {
  if (row.freshness !== 'live' || readingTime(row) <= window.observedAt) return false;
  const reading = row.windows.find((item) => sameWindowIdentity(window.type, window.label, item));
  const utilization = reading?.utilization;
  return typeof utilization === 'number' && Number.isFinite(utilization) && utilization >= 0 && utilization < 1;
}

function notify(state: AdmissionState): void {
  if (active !== state) return;
  try { state.onChange?.(); } catch (error) { log.warn(`Quota change callback failed: ${String(error)}`); }
}

function reportFailure(error: unknown): void {
  log.warn(`Quota state update failed: ${String(error)}`);
}

function clearTimer(state: AdmissionState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
}

function resetTimes(state: AdmissionState): number[] {
  const windows = [
    ...allHardBlocks(state).flatMap((block) => block.windows),
    ...[...state.usage.values()].flatMap((row) => row.windows),
  ];
  return windows.flatMap((window) => {
    const reset = epochMs(window.resetsAt);
    return reset !== null && reset > state.now() ? [reset] : [];
  });
}

function schedule(state: AdmissionState, retry = false): void {
  clearTimer(state);
  if (active !== state) return;
  const resets = resetTimes(state);
  if (!retry && resets.length === 0) return;
  const delay = retry ? 5_000 : Math.min(...resets) - state.now();
  state.timer = setTimeout(() => {
    void mutations.run(() => expire(state)).catch((error) => { reportFailure(error); schedule(state, true); });
  }, Math.min(Math.max(delay, 0), 2_147_483_647));
  state.timer.unref?.();
}

async function publish(state: AdmissionState, blocks: HardQuotaBlock[]): Promise<void> {
  const observed = [...state.observed];
  try { await state.persistence.save(structuredClone(blocks)); }
  catch (error) { schedule(state, true); throw error; }
  if (active !== state) return;
  state.blocks = blocks;
  for (const block of observed) state.observed.delete(block);
  schedule(state);
  notify(state);
}

function retainedBlocks(state: AdmissionState, recover: boolean): HardQuotaBlock[] {
  return allHardBlocks(state).map((block) => {
    const row = state.usage.get(key(block.provider, block.route));
    const windows = block.windows.filter((window) => {
      const reset = epochMs(window.resetsAt);
      if (reset !== null && reset <= state.now()) return false;
      return !(recover && row && validRecovery(row, window));
    });
    return { ...block, windows };
  }).filter((block) => block.windows.length > 0);
}

function windowCount(blocks: HardQuotaBlock[]): number {
  return blocks.reduce((sum, block) => sum + block.windows.length, 0);
}

async function expire(state: AdmissionState, recover = false): Promise<void> {
  if (active !== state) return;
  const blocks = retainedBlocks(state, recover);
  if (state.observed.size || windowCount(blocks) !== windowCount(state.blocks)) await publish(state, blocks);
  else { schedule(state); if (!recover) notify(state); }
}

/** No probes: hydrate independently persisted hard latches and the latest usage table. */
export async function initQuotaAdmission(options: QuotaAdmissionOptions = {}): Promise<void> {
  disposeQuotaAdmission();
  const state: AdmissionState = {
    persistence: options.persistence ?? {
      load: () => providerStateRepo.getHardQuotaBlocks(),
      save: (blocks) => providerStateRepo.setHardQuotaBlocks(blocks),
    },
    now: options.now ?? Date.now, onChange: options.onChange,
    blocks: [], observed: new Set(), usage: new Map(), timer: null,
  };
  active = state;
  await mutations.run(async () => {
    const blocks = await state.persistence.load();
    const records = await (options.loadUsage ?? (() => providerStateRepo.getProviderUsage()))();
    if (active !== state) return;
    state.blocks = structuredClone(blocks);
    rememberUsage(state, records);
    const retained = retainedBlocks(state, true);
    if (windowCount(retained) !== windowCount(blocks)) await publish(state, retained);
    else schedule(state);
  });
}

function rememberUsage(state: AdmissionState, records: readonly ProviderUsage[]): void {
  for (const row of records) {
    if (row.billing === 'api') continue;
    const existing = state.usage.get(usageKey(row));
    if (existing && readingTime(row) < readingTime(existing)) continue;
    state.usage.set(usageKey(row), structuredClone(row));
  }
}

/** Called after usage persistence succeeds. Soft admission updates synchronously; hard recovery
 *  is serialized and published only after its own persistence succeeds. Never throws to a reader. */
export function observeQuotaUsage(records: readonly ProviderUsage[]): void {
  const state = active;
  if (!state) return;
  rememberUsage(state, records);
  schedule(state);
  notify(state);
  void mutations.run(() => expire(state, true)).catch(reportFailure);
}

function rejectionBlock(raw: QuotaRejection, source: string | QuotaSource, now: number): HardQuotaBlock {
  const origin = typeof source === 'string' ? { provider: source } : source;
  const observedAt = epochMs(raw.observedAt ?? origin.observedAt) ?? now;
  const reset = epochMs(raw.resetsAt);
  return {
    provider: origin.provider.trim(), route: origin.mode || defaultRoute(origin.provider),
    windows: [{ type: raw.rateLimitType!, ...(raw.rateLimitLabel ? { label: raw.rateLimitLabel } : {}),
      resetsAt: reset === null ? null : reset / 1000, observedAt }],
  };
}

function upsertHardWindow(block: HardQuotaBlock, window: HardQuotaWindow): boolean {
  const index = block.windows.findIndex((item) => sameWindowIdentity(window.type, window.label, item));
  if (index < 0) { block.windows.push(window); return true; }
  if (block.windows[index].observedAt > window.observedAt) return false;
  block.windows[index] = window;
  return true;
}

/** Merge observations without allowing an older rejection to replace newer evidence. */
function allHardBlocks(state: AdmissionState): HardQuotaBlock[] {
  const blocks = structuredClone(state.blocks);
  for (const incoming of state.observed) {
    const block = blocks.find(item => item.provider === incoming.provider && item.route === incoming.route);
    if (block) upsertHardWindow(block, structuredClone(incoming.windows[0]));
    else blocks.push(structuredClone(incoming));
  }
  return blocks;
}

function rejectionSuperseded(state: AdmissionState, incoming: HardQuotaBlock): boolean {
  const window = incoming.windows[0];
  const reset = epochMs(window.resetsAt);
  if (reset !== null && reset <= state.now()) return true;
  const row = state.usage.get(key(incoming.provider, incoming.route));
  return !!row && validRecovery(row, window);
}

function addRejection(state: AdmissionState, incoming: HardQuotaBlock): HardQuotaBlock[] | null {
  if (rejectionSuperseded(state, incoming)) return null;
  const window = incoming.windows[0];
  const blocks = allHardBlocks(state);
  const block = blocks.find((item) => item.provider === incoming.provider && item.route === incoming.route);
  if (!block) return [...blocks, incoming];
  return upsertHardWindow(block, window) ? blocks : null;
}

/** Confirmed usage-window rejection only. Generic 429/RPM/outage/auth failures are not evidence.
 *  Capture observation time before waiting for a write, never substitute the later commit time. */
export async function recordQuotaRejection(
  rawInfo: QuotaRejection | null | undefined, source?: string | QuotaSource,
): Promise<void> {
  const state = active;
  if (!state || !source || rawInfo?.status !== 'rejected' || !QUOTA_TYPES.has(rawInfo.rateLimitType ?? '')) return;
  const incoming = rejectionBlock(rawInfo, source, state.now());
  if (!incoming.provider || !addRejection(state, incoming)) return;
  state.observed.add(incoming);
  schedule(state);
  notify(state);
  await mutations.run(() => expire(state, true));
}

function softWindow(state: AdmissionState, row: ProviderUsage, window: UsageWindow, model: string): boolean {
  if (row.freshness !== 'live' || !readingTime(row) || !QUOTA_TYPES.has(window.type)) return false;
  if (!modelMatches(window, model) || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization)) return false;
  const reset = epochMs(window.resetsAt);
  if (reset !== null && reset <= state.now()) return false;
  const policy = resolveProviderPolicy(row.provider, row.route, window.type, window.label);
  return policy.enabled && window.utilization >= thresholdFor(window.type, policy.threshold);
}

/** Human/maintenance bypass soft policy; cache refresh bypasses only non-weekly soft windows. */
export function quotaPauseFor(
  selection: EngineSelection, purpose: 'human' | 'automatic' | 'maintenance' | 'cache-refresh',
): QuotaPause | null {
  const state = active;
  const provider = selection.backend === 'claude' ? 'anthropic' : selection.provider;
  if (!state || !provider) return null;
  return selectionPause(state, selection, provider, purpose);
}

function selectionPause(
  state: AdmissionState, selection: EngineSelection, provider: string, purpose: string,
): QuotaPause | null {
  const route = routeName(selection);
  const hard = hardPause(state, provider, route, selection.model);
  if (hard) return hard;
  if (purpose === 'cache-refresh') return softPause(state, provider, route, selection.model, true);
  return purpose === 'automatic' ? softPause(state, provider, route, selection.model) : null;
}

function hardPause(state: AdmissionState, provider: string, route: string, model: string): QuotaPause | null {
  const block = allHardBlocks(state).find((item) => item.provider === provider && item.route === route);
  const windows = block?.windows.filter((window) => modelMatches(window, model)) ?? [];
  return windows.length ? pause('hard', provider, route, windows) : null;
}

function softPause(state: AdmissionState, provider: string, route: string, model: string, weeklyOnly = false): QuotaPause | null {
  const row = state.usage.get(key(provider, route));
  const windows = row?.windows.filter((window) =>
    (!weeklyOnly || isWeeklyQuotaWindow(window)) && softWindow(state, row, window, model)) ?? [];
  return windows.length ? pause('soft', provider, route, windows) : null;
}

function pause(kind: QuotaPause['kind'], provider: string, route: string, windows: QuotaPause['windows']): QuotaPause {
  return { kind, provider, route, windows: windows.map(({ type, label, resetsAt }) => ({ type, ...(label ? { label } : {}), resetsAt })) };
}

/** Await already queued persistence, useful for shutdown and deterministic tests. */
export async function flushQuotaAdmission(): Promise<void> {
  await mutations.run(() => undefined);
}

export function disposeQuotaAdmission(): void {
  if (active) clearTimer(active);
  active = null;
}

export const _testReset = disposeQuotaAdmission;
