import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import type { EngineSelection } from '../src/domain/agents/engine-selection.js';
import type { ProviderUsage } from '../src/domain/costs/usage-store.js';
import {
  disposeQuotaAdmission, flushQuotaAdmission, initQuotaAdmission, observeQuotaUsage,
  quotaPauseFor, recordQuotaRejection, type HardQuotaBlock,
} from '../src/domain/costs/quota-admission.js';
import { disposeQuotaOverrides, grantQuotaOverride, initQuotaOverrides, revokeQuotaOverride } from '../src/domain/costs/quota-overrides.js';

const NOW = 1_800_000_000_000;
const selection: EngineSelection = {
  backend: 'claude', provider: null, connection: 'work', model: 'claude-sonnet-4-5', thinking: null,
};
let saved: HardQuotaBlock[];
const pause = (purpose: 'human' | 'automatic' | 'maintenance' | 'cache-refresh' = 'automatic', ref = selection) => quotaPauseFor(ref, purpose);
const origin = { provider: 'anthropic', displayName: 'Anthropic', mode: 'work' };

function usage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    provider: 'anthropic', route: 'work', billing: 'subscription', displayName: 'Anthropic', modes: ['work'],
    observedAt: NOW / 1000, freshness: 'live',
    windows: [{ type: 'five_hour', utilization: 0.91, resetsAt: NOW / 1000 + 300 }], ...overrides,
  };
}

async function boot(records: ProviderUsage[] = [], options: Parameters<typeof initQuotaAdmission>[0] = {}) {
  await initQuotaAdmission({
    persistence: { load: async () => saved, save: async (next) => { saved = structuredClone(next); } },
    loadUsage: async () => records, ...options,
  });
}

async function reject(type = 'five_hour', resetsAt?: number, extra = {}) {
  await recordQuotaRejection({ status: 'rejected', rateLimitType: type, resetsAt, ...extra }, origin);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saved = [];
  await boot();
});
afterEach(() => {
  disposeQuotaAdmission();
  disposeQuotaOverrides();
  resetSettingsForTests();
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true });
  vi.useRealTimers();
});

test('fresh account usage soft-pauses automatic work without a CLI warning', () => {
  observeQuotaUsage([usage()]);
  expect(pause()).toMatchObject({ kind: 'soft', provider: 'anthropic', route: 'work' });
  expect(pause('human')).toBeNull();
  expect(pause('maintenance')).toBeNull();
  expect(pause('automatic', { ...selection, connection: 'other' })).toBeNull();
});

test('account overrides apply dynamically while stale and metered rows cannot erase quota evidence', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.95 }] },
  } } } });
  observeQuotaUsage([usage()]);
  expect(pause()).toBeNull();
  observeQuotaUsage([usage({ windows: [{ type: 'five_hour', utilization: 0.95, resetsAt: null }] })]);
  expect(pause()?.kind).toBe('soft');
  observeQuotaUsage([usage({ freshness: 'stale' })]);
  expect(pause()?.kind).toBe('soft');
  observeQuotaUsage([usage({ billing: 'api' })]);
  expect(pause()?.kind).toBe('soft');
});

test('a window whose switch is off pauses nothing, its stop threshold included', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: false, stopThreshold: 0.95 }] },
  } } } });
  observeQuotaUsage([usage({ windows: [{ type: 'five_hour', utilization: 0.96, resetsAt: NOW / 1000 + 300 }] })]);
  expect(pause()).toBeNull();
});

test('a stop threshold below the soft threshold pauses automatic work from the stop threshold', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.99, stopThreshold: 0.95 }] },
  } } } });
  observeQuotaUsage([usage({ windows: [{ type: 'five_hour', utilization: 0.96, resetsAt: NOW / 1000 + 300 }] })]);
  expect(pause()?.kind).toBe('soft');
  expect(pause('human')).toBeNull();
  expect(pause('cache-refresh')).toBeNull();
});

test('a released account passes the soft pause until it is taken back, never a hard rejection', async () => {
  await initQuotaOverrides({ persistence: { load: async () => [], save: async () => {} } });
  observeQuotaUsage([usage()]);
  expect(pause()?.kind).toBe('soft');
  await grantQuotaOverride('anthropic', 'work', NOW / 1000 + 300);
  expect(pause()).toBeNull();
  expect(pause('automatic', { ...selection, connection: 'other' })).toBeNull();
  await revokeQuotaOverride('anthropic', 'work');
  expect(pause()?.kind).toBe('soft');
  await grantQuotaOverride('anthropic', 'work', NOW / 1000 + 300);
  await reject('five_hour');
  expect(pause()?.kind).toBe('hard');
});

test('a release ends by itself at its time', async () => {
  await initQuotaOverrides({ persistence: { load: async () => [], save: async () => {} } });
  observeQuotaUsage([usage()]);
  await grantQuotaOverride('anthropic', 'work', NOW / 1000 + 60);
  expect(pause()).toBeNull();
  await vi.advanceTimersByTimeAsync(61_000);
  expect(pause()?.kind).toBe('soft');
});

test('model-scoped windows only pause matching models', async () => {
  await reject('model_scoped', undefined, { rateLimitLabel: 'Sonnet' });
  expect(pause('human')?.kind).toBe('hard');
  expect(pause('automatic', { ...selection, model: 'claude-opus-4-5' })).toBeNull();
  observeQuotaUsage([usage({ windows: [{ type: 'model_scoped', label: 'Opus', utilization: 0.95, resetsAt: null }] })]);
  expect(pause('automatic', { ...selection, model: 'claude-opus-4-5' })?.kind).toBe('soft');
});

test('PI default login and explicit account routes are distinct', async () => {
  const ref: EngineSelection = { ...selection, backend: 'pi', provider: 'openai-codex', connection: null, model: 'gpt-5' };
  observeQuotaUsage([usage({ provider: 'openai-codex', route: undefined })]);
  expect(pause('automatic', ref)?.route).toBe('openai-codex');
  expect(pause('automatic', { ...ref, connection: 'work' })).toBeNull();
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'codex_primary' }, 'openai-codex');
  expect(pause('maintenance', ref)?.kind).toBe('hard');
});

test('disabled soft policy never bypasses a refusal, which without a reset ends a window span later', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { enabled: false } } });
  await reject();
  for (const purpose of ['human', 'automatic', 'maintenance'] as const) {
    expect(pause(purpose)).toMatchObject({ kind: 'hard', windows: [{ type: 'five_hour', resetsAt: NOW / 1000 + 5 * 3600 }] });
  }
  await vi.advanceTimersByTimeAsync(5 * 3600 * 1000);
  expect(pause('human')).toBeNull();
});

test('a weekly refusal without a reset lasts at most a week', async () => {
  await reject('seven_day');
  expect(pause('maintenance')?.windows).toEqual([{ type: 'seven_day', resetsAt: NOW / 1000 + 7 * 86_400 }]);
});

test('a refusal without a reset ends at the same window\'s measured reset when that lies ahead', async () => {
  observeQuotaUsage([usage({ windows: [
    { type: 'five_hour', utilization: 1, resetsAt: NOW / 1000 + 600 },
    { type: 'seven_day', utilization: 0.4, resetsAt: NOW / 1000 + 86_400 },
  ] })]);
  await flushQuotaAdmission();
  await reject();
  expect(pause('maintenance')?.windows).toEqual([{ type: 'five_hour', resetsAt: NOW / 1000 + 600 }]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(pause('maintenance')).toBeNull();
});

test('a measured reset from before the refusal is stale, so the window span applies', async () => {
  observeQuotaUsage([usage({ observedAt: NOW / 1000 - 7200, windows: [{ type: 'five_hour', utilization: 1, resetsAt: NOW / 1000 - 60 }] })]);
  await flushQuotaAdmission();
  await reject();
  expect(pause('maintenance')?.windows).toEqual([{ type: 'five_hour', resetsAt: NOW / 1000 + 5 * 3600 }]);
});

test('a stored refusal without a reset is bounded when loaded, then expires', async () => {
  saved = [{ provider: 'anthropic', route: 'work', windows: [{ type: 'five_hour', resetsAt: null, observedAt: NOW - 3_600_000 }] }];
  await boot();
  expect(pause('maintenance')?.windows).toEqual([{ type: 'five_hour', resetsAt: NOW / 1000 + 4 * 3600 }]);
  expect(saved[0].windows[0].resetsAt).toBe(NOW / 1000 + 4 * 3600);
  await vi.advanceTimersByTimeAsync(4 * 3600 * 1000);
  expect(pause('maintenance')).toBeNull();
});

test.each(['rpm', 'requests', 'outage', '429', '529', 'auth', 'network'])('generic %s is not a hard quota rejection', async (type) => {
  await reject(type);
  expect(pause('human')).toBeNull();
});

test('warnings are not confirmed rejections', async () => {
  await recordQuotaRejection({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 1 }, origin);
  expect(pause('human')).toBeNull();
});

test('known resets release independently and notify without clearing the weekly window', async () => {
  const changed = vi.fn();
  await boot([], { onChange: changed });
  await reject('five_hour', NOW / 1000 + 10);
  await reject('seven_day', NOW / 1000 + 100);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pause('human')?.windows.map((w) => w.type)).toEqual(['seven_day']);
  expect(saved[0].windows.map((w) => w.type)).toEqual(['seven_day']);
  expect(changed).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(pause('human')).toBeNull();
});

test('only a newer live matching recovery reading can release an unknown-reset latch', async () => {
  await reject();
  for (const row of [usage(), usage({ observedAt: NOW / 1000 - 1 }), usage({ freshness: 'stale', observedAt: NOW / 1000 + 1 }), usage({ route: 'other', observedAt: NOW / 1000 + 1 })]) {
    observeQuotaUsage([row]);
    await flushQuotaAdmission();
    expect(pause('human')?.kind).toBe('hard');
  }
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 2, windows: [{ type: 'seven_day', utilization: 0, resetsAt: null }] })]);
  await flushQuotaAdmission();
  expect(pause('human')?.kind).toBe('hard');
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 3 })]);
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
  expect(pause()?.kind).toBe('soft');
});

test.each([null, -1, NaN, 1])('invalid or exhausted utilization %s cannot release a hard latch', async (utilization) => {
  await reject();
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization, resetsAt: null }] })]);
  await flushQuotaAdmission();
  expect(pause('human')?.kind).toBe('hard');
});

test('source timestamps accept seconds and milliseconds and late rejections do not undo recovery', async () => {
  await reject('five_hour', undefined, { observedAt: NOW / 1000 - 2 });
  observeQuotaUsage([usage({ observedAt: NOW - 1_000 })]);
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
  await reject('five_hour', undefined, { observedAt: NOW / 1000 - 2 });
  expect(pause('human')).toBeNull();
});

test('init hydrates hard latches and latest usage snapshots', async () => {
  await reject('seven_day');
  disposeQuotaAdmission();
  await boot([usage()]);
  expect(pause('human')?.kind).toBe('hard');
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 1, windows: [{ type: 'seven_day', utilization: 0.2, resetsAt: null }] })]);
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
  disposeQuotaAdmission();
  await boot([usage()]);
  expect(pause()?.kind).toBe('soft');
});

test('a confirmed rejection blocks immediately even if persistence fails', async () => {
  await boot([], { persistence: { load: async () => [], save: async () => { throw new Error('disk unavailable'); } } });
  await expect(reject()).rejects.toThrow('disk unavailable');
  expect(pause('human')?.kind).toBe('hard');
  expect(pause('maintenance')?.kind).toBe('hard');
});

test('blocking is immediate before persistence; a disposed generation cannot publish into its successor', async () => {
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const write = new Promise<void>((resolve) => { finish = resolve; });
  await boot([], { persistence: { load: async () => [], save: async () => { entered(); await write; } } });
  const pending = reject();
  const beforeWrite = pause('human')?.kind;
  await started;
  const duringWrite = pause('maintenance')?.kind;
  disposeQuotaAdmission();
  finish();
  await pending;
  await boot();
  expect(beforeWrite).toBe('hard');
  expect(duringWrite).toBe('hard');
  expect(pause('human')).toBeNull();
});

test('recovery persistence failure retains the hard latch', async () => {
  let fail = false;
  await boot([], { persistence: { load: async () => [], save: async (next) => {
    if (fail) throw new Error('disk unavailable');
    saved = next;
  } } });
  await reject();
  fail = true;
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 1 })]);
  await flushQuotaAdmission();
  expect(pause('human')?.kind).toBe('hard');
});


test('late rejection events whose known reset already passed do not create a permanent latch', async () => {
  await reject('five_hour', NOW / 1000 - 1, { observedAt: NOW / 1000 - 10 });
  await vi.advanceTimersByTimeAsync(1);
  expect(pause('human')).toBeNull();
  expect(saved).toEqual([]);
});

test('a failed known-reset expiry retries without releasing other windows', async () => {
  let fail = false;
  await boot([], { persistence: { load: async () => [], save: async (next) => {
    if (fail) throw new Error('disk unavailable');
    saved = structuredClone(next);
  } } });
  await reject('five_hour', NOW / 1000 + 1);
  await reject('seven_day');
  fail = true;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pause('human')?.windows).toHaveLength(2);
  fail = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(pause('human')?.windows.map((w) => w.type)).toEqual(['seven_day']);
});

test('hard recovery remains invisible until its durable write completes', async () => {
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let delay = false;
  await boot([], { persistence: { load: async () => [], save: async (next) => {
    if (delay) { entered(); await new Promise<void>((resolve) => { finish = resolve; }); }
    saved = next;
  } } });
  await reject();
  delay = true;
  observeQuotaUsage([usage({ observedAt: NOW / 1000 + 1 })]);
  await started;
  expect(pause('human')?.kind).toBe('hard');
  finish();
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
});

test('reinitialization hydrates only after an older generation finishes its pending write', async () => {
  let finish!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let delay = true;
  const persistence = { load: async () => saved, save: async (next: HardQuotaBlock[]) => {
    if (delay) { entered(); await new Promise<void>((resolve) => { finish = resolve; }); }
    saved = structuredClone(next);
  } };
  await boot([], { persistence });
  const pending = reject('seven_day');
  await started;
  const reinitialized = boot([], { persistence });
  delay = false;
  finish();
  await Promise.all([pending, reinitialized]);
  expect(pause('human')?.windows.map((w) => w.type)).toEqual(['seven_day']);
  await reject('five_hour');
  expect(saved[0].windows).toHaveLength(2);
});

test('source observation timestamp is preserved while waiting for serialization', async () => {
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour' }, {
    ...origin, observedAt: NOW / 1000 - 2,
  });
  expect(saved[0].windows[0].observedAt).toBe(NOW - 2_000);
  observeQuotaUsage([usage({ observedAt: NOW / 1000 - 1 })]);
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
});


test('the singleton usage store updates quota admission after saving a reading', async () => {
  const { usageStore } = await import('../src/domain/costs/usage-store.js');
  await usageStore.update(usage());
  expect(pause()?.kind).toBe('soft');
  await reject();
  await usageStore.update(usage({ observedAt: NOW / 1000 + 1 }));
  await flushQuotaAdmission();
  expect(pause('human')).toBeNull();
});


test('cache refresh bypasses five-hour soft pause, not weekly soft pause', () => {
  observeQuotaUsage([usage()]);
  expect(pause('cache-refresh')).toBeNull();
  observeQuotaUsage([usage({ windows: [
    { type: 'five_hour', utilization: 0.91, resetsAt: NOW / 1000 + 300 },
    { type: 'seven_day', utilization: 0.97, resetsAt: NOW / 1000 + 600 },
  ] })]);
  expect(pause('cache-refresh')).toMatchObject({ kind: 'soft', windows: [{ type: 'seven_day' }] });
  expect(pause('maintenance')).toBeNull();
});

test('cache refresh respects model weekly limits and any hard rejection', async () => {
  observeQuotaUsage([usage({ windows: [{ type: 'model_scoped', label: 'Sonnet', utilization: 0.98, resetsAt: null }] })]);
  expect(pause('cache-refresh')?.kind).toBe('soft');
  expect(pause('cache-refresh', { ...selection, model: 'claude-opus-4-5' })).toBeNull();
  await reject('five_hour');
  expect(pause('cache-refresh')?.kind).toBe('hard');
});


test('five-hour reset does not release a weekly cache-refresh soft pause', async () => {
  observeQuotaUsage([usage({ windows: [
    { type: 'five_hour', utilization: 0.99, resetsAt: NOW / 1000 + 10 },
    { type: 'seven_day', utilization: 0.97, resetsAt: NOW / 1000 + 100 },
  ] })]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pause('cache-refresh')?.windows.map((w) => w.type)).toEqual(['seven_day']);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(pause('cache-refresh')).toBeNull();
});
