import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import { MockAdapter } from '../src/platform/testing.js';
import type { ProviderUsage } from '../src/domain/costs/usage-store.js';
import {
  disposeQuotaAdmission, initQuotaAdmission, observeQuotaUsage, quotaPauseFor, recordQuotaRejection,
} from '../src/domain/costs/quota-admission.js';
import { disposeQuotaOverrides, initQuotaOverrides, listQuotaOverrides } from '../src/domain/costs/quota-overrides.js';
import {
  _testReset as resetThrottle, getThrottleState, handleRateLimitEvent, initRateLimitThrottle,
} from '../src/domain/costs/rate-limit-throttle.js';
import { quotaGateAccounts, releaseQuota, releaseQuotaByKey, restoreQuota } from '../src/domain/costs/quota-gate.js';
import { _testResetQuotaReadings, noteQuotaReading } from '../src/domain/costs/quota-readings.js';

const NOW = 1_800_000_000_000;
const RESET_5H = NOW / 1000 + 3600;
const RESET_7D = NOW / 1000 + 3 * 86400;
const selection = { backend: 'claude' as const, provider: null, connection: 'work', model: 'claude-sonnet-4-5', thinking: null };
const source = { provider: 'anthropic', displayName: 'Anthropic', mode: 'work' };

function usage(fiveHour: number, sevenDay: number): ProviderUsage {
  return {
    provider: 'anthropic', route: 'work', billing: 'subscription', displayName: 'Anthropic (work)', modes: ['work'],
    observedAt: NOW / 1000, freshness: 'live',
    windows: [
      { type: 'five_hour', utilization: fiveHour, resetsAt: RESET_5H },
      { type: 'seven_day', utilization: sevenDay, resetsAt: RESET_7D },
    ],
  };
}

function account() {
  return quotaGateAccounts(NOW).find((item) => item.key === 'anthropic::work')!;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8, stopThreshold: 0.95 }] },
  } } } });
  await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] });
  await initQuotaOverrides({ persistence: { load: async () => [], save: async () => {} } });
  let saved: any = null;
  await initRateLimitThrottle(new MockAdapter({ adminChannel: 'admin' }), {
    save: async (state) => { saved = state; }, load: async () => saved,
  });
});

afterEach(() => {
  disposeQuotaAdmission();
  disposeQuotaOverrides();
  resetThrottle();
  _testResetQuotaReadings();
  resetSettingsForTests();
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true });
  vi.useRealTimers();
});

test('each window reports its thresholds, where they came from, and its state', () => {
  observeQuotaUsage([usage(0.5, 0.92)]);
  const view = account();
  const five = view.windows.find((item) => item.type === 'five_hour')!;
  const seven = view.windows.find((item) => item.type === 'seven_day')!;
  expect(five).toMatchObject({ utilization: 0.5, pauseAt: 0.8, stopAt: 0.95, policySource: 'account', state: 'ok' });
  expect(seven).toMatchObject({ utilization: 0.92, pauseAt: 0.95, stopAt: null, policySource: 'default', state: 'near' });
  expect(view.state).toBe('near');
  expect(view.blockedUntil).toBeNull();
});

test('past a threshold the account is paused until its latest blocking reset, and stopping past the stop', () => {
  observeQuotaUsage([usage(0.85, 0.96)]);
  expect(account()).toMatchObject({ state: 'paused', blockedUntil: RESET_7D });
  observeQuotaUsage([{ ...usage(0.96, 0.5), observedAt: NOW / 1000 + 1 }]);
  expect(account().windows.find((item) => item.type === 'five_hour')?.state).toBe('stopping');
  expect(account().state).toBe('stopping');
});

test('a switched-off window pauses nothing and shows no thresholds', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: false, stopThreshold: 0.95 }] },
  } } } });
  observeQuotaUsage([usage(0.99, 0.1)]);
  expect(account().windows.find((item) => item.type === 'five_hour')).toMatchObject({ enabled: false, pauseAt: null, stopAt: null, state: 'ok' });
});

test('a rising window due at its threshold within half an hour reads as near, with its time', () => {
  for (let i = 0; i < 4; i++) {
    noteQuotaReading({ provider: 'anthropic', route: 'work', type: 'five_hour', utilization: 0.6 + i * 0.04, resetsAt: RESET_5H, observedAt: NOW - (3 - i) * 600_000 });
  }
  observeQuotaUsage([usage(0.72, 0.1)]);
  const five = account().windows.find((item) => item.type === 'five_hour')!;
  expect(five.state).toBe('near');
  expect(five.pauseEta).toBe(NOW / 1000 + 1200);
  expect(five.ratePerHour).toBeCloseTo(0.24, 5);
});

test('a release lets automatic work through until the blocking reset, and restoring pauses it again', async () => {
  observeQuotaUsage([usage(0.85, 0.5)]);
  await handleRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: RESET_5H }, source);
  expect(getThrottleState().providers).toHaveLength(1);
  expect(quotaPauseFor(selection, 'automatic')?.kind).toBe('soft');

  const { override } = await releaseQuota('anthropic', 'work', null, NOW);
  expect(override?.until).toBe(RESET_5H);
  expect(quotaPauseFor(selection, 'automatic')).toBeNull();
  expect(getThrottleState().providers).toHaveLength(0);
  expect(account()).toMatchObject({ state: 'released', releasedUntil: RESET_5H });

  await handleRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.86, resetsAt: RESET_5H }, source);
  expect(getThrottleState().providers).toHaveLength(0);

  expect(await restoreQuota('anthropic', 'work')).toBe(true);
  expect(listQuotaOverrides()).toEqual([]);
  expect(quotaPauseFor(selection, 'automatic')?.kind).toBe('soft');
  expect(getThrottleState().providers.map((item) => item.route)).toEqual(['work']);
});

test('a release can be given for a set time, and never lifts a provider rejection', async () => {
  observeQuotaUsage([usage(0.85, 0.5)]);
  const { override } = await releaseQuota('anthropic', 'work', NOW / 1000 + 600, NOW);
  expect(override?.until).toBe(NOW / 1000 + 600);
  await recordQuotaRejection({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET_5H }, source);
  expect(quotaPauseFor(selection, 'automatic')?.kind).toBe('hard');
  expect(account().state).toBe('exhausted');
});

test('a throttle row key releases its account; a bare provider clears only its outage', async () => {
  observeQuotaUsage([usage(0.85, 0.5)]);
  await handleRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: RESET_5H }, source);
  const cleared = await releaseQuotaByKey('anthropic::work');
  expect(cleared.cleared.map((item) => item.route)).toEqual(['work']);
  expect(listQuotaOverrides().map((item) => item.route)).toEqual(['work']);
});
