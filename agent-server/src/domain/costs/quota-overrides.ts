// A person's release of one account's quota pause. While it lasts, the soft pause, the throttle a
// warning would arm and the five-hour stop all let that account's automatic work through; a
// provider's own rejection (the hard latch) still blocks. It ends at `until` or when revoked.
import { AsyncMutex } from '@core/async-mutex.js';
import { createLogger } from '@core/log.js';

export interface QuotaOverride {
  provider: string;
  route: string;
  /** Epoch seconds. */
  until: number;
  /** Epoch milliseconds. */
  createdAt: number;
}

export interface QuotaOverridePersistence {
  load(): Promise<QuotaOverride[]>;
  save(overrides: QuotaOverride[]): Promise<void>;
}

export interface QuotaOverrideOptions {
  persistence: QuotaOverridePersistence;
  onChange?: () => void;
  now?: () => number;
}

interface OverrideState {
  persistence: QuotaOverridePersistence;
  onChange?: () => void;
  now: () => number;
  overrides: QuotaOverride[];
  timer: ReturnType<typeof setTimeout> | null;
}

const log = createLogger('quota-overrides');
const mutations = new AsyncMutex();
let active: OverrideState | null = null;

function same(a: Pick<QuotaOverride, 'provider' | 'route'>, provider: string, route: string): boolean {
  return a.provider === provider && a.route === route;
}

function live(state: OverrideState): QuotaOverride[] {
  return state.overrides.filter((item) => item.until * 1000 > state.now());
}

function notify(state: OverrideState): void {
  try { state.onChange?.(); } catch (error) { log.warn(`Override change callback failed: ${String(error)}`); }
}

function schedule(state: OverrideState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  if (active !== state || state.overrides.length === 0) return;
  const next = Math.min(...state.overrides.map((item) => item.until * 1000));
  const delay = Math.min(Math.max(next - state.now(), 0), 2_147_483_647);
  state.timer = setTimeout(() => { void mutations.run(() => expire(state)); }, delay);
  state.timer.unref?.();
}

async function commit(state: OverrideState, next: QuotaOverride[]): Promise<void> {
  await state.persistence.save(structuredClone(next));
  if (active !== state) return;
  state.overrides = next;
  schedule(state);
  notify(state);
}

async function expire(state: OverrideState): Promise<void> {
  if (active !== state) return;
  const kept = live(state);
  if (kept.length !== state.overrides.length) {
    log.info(`Quota override expired: ${state.overrides.length - kept.length}`);
    await commit(state, kept).catch((error) => { log.warn(`Override expiry not saved: ${String(error)}`); schedule(state); });
  } else schedule(state);
}

export async function initQuotaOverrides(options: QuotaOverrideOptions): Promise<void> {
  disposeQuotaOverrides();
  const state: OverrideState = {
    persistence: options.persistence, onChange: options.onChange, now: options.now ?? Date.now,
    overrides: [], timer: null,
  };
  active = state;
  await mutations.run(async () => {
    const loaded = await state.persistence.load();
    if (active !== state) return;
    state.overrides = loaded;
    const kept = live(state);
    if (kept.length !== loaded.length) await commit(state, kept);
    else schedule(state);
  });
}

/** Release `provider`/`route` until `until` (epoch seconds), replacing any earlier release. */
export async function grantQuotaOverride(provider: string, route: string, until: number): Promise<QuotaOverride | null> {
  const state = active;
  if (!state || until * 1000 <= state.now()) return null;
  const override: QuotaOverride = { provider, route, until: Math.floor(until), createdAt: state.now() };
  await mutations.run(() => commit(state, [...live(state).filter((item) => !same(item, provider, route)), override]));
  log.info(`Quota override granted: ${provider}::${route} until ${override.until}`);
  return override;
}

export async function revokeQuotaOverride(provider: string, route: string): Promise<boolean> {
  const state = active;
  if (!state || !state.overrides.some((item) => same(item, provider, route))) return false;
  await mutations.run(() => commit(state, state.overrides.filter((item) => !same(item, provider, route))));
  log.info(`Quota override revoked: ${provider}::${route}`);
  return true;
}

export function quotaOverrideFor(provider: string, route: string | null | undefined): QuotaOverride | null {
  const state = active;
  if (!state || !route) return null;
  return live(state).find((item) => same(item, provider, route)) ?? null;
}

export function listQuotaOverrides(): QuotaOverride[] {
  return active ? structuredClone(live(active)) : [];
}

export async function flushQuotaOverrides(): Promise<void> {
  await mutations.run(() => undefined);
}

export function disposeQuotaOverrides(): void {
  if (active?.timer) clearTimeout(active.timer);
  active = null;
}
