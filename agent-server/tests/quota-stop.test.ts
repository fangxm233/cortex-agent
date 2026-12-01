import { afterEach, beforeEach, expect, test } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR, QUOTA_STOP_FILE } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import type { RunningExecution } from '../src/core/run-registry.js';
import type { ProviderUsage } from '../src/domain/costs/usage-store.js';
import {
  disposeQuotaStop, flushQuotaStop, initQuotaStop, noteQuotaStopReading, observeQuotaStopRateLimit,
  observeQuotaStopUsage, personRunKeys, quotaStopMessage, refreshQuotaStop, type QuotaStopEntry,
} from '../src/domain/costs/quota-stop.js';
import {
  disposeQuotaOverrides, grantQuotaOverride, initQuotaOverrides, revokeQuotaOverride,
} from '../src/domain/costs/quota-overrides.js';

const NOW = 1_800_000_000_000;
const RESET = NOW / 1000 + 3600;
let now = NOW;
let activated: Array<{ route: string; entry: QuotaStopEntry }>;
let active: Set<string>;
let exempt: string[];
let failActivation = false;

function stored(): any {
  return existsSync(QUOTA_STOP_FILE) ? JSON.parse(readFileSync(QUOTA_STOP_FILE, 'utf8')) : null;
}

async function boot() {
  await initQuotaStop({
    activateThrottle: async (route, entry) => {
      if (failActivation) throw new Error('persist failed');
      activated.push({ route, entry });
      active.add(route);
    },
    throttleActive: (route) => active.has(route),
    exemptKeys: () => exempt,
    now: () => now,
  });
}

function reading(utilization: number, route = 'subscription', resetsAt = RESET) {
  return noteQuotaStopReading({ route, utilization, resetsAt, observedAt: now });
}

beforeEach(async () => {
  now = NOW;
  activated = [];
  active = new Set();
  exempt = [];
  failActivation = false;
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    subscription: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8, stopThreshold: 0.97 }] },
    school: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8 }] },
  } } } });
  await boot();
});

afterEach(() => {
  disposeQuotaStop();
  disposeQuotaOverrides();
  resetSettingsForTests();
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true });
  rmSync(QUOTA_STOP_FILE, { force: true });
});

test('below the stop threshold nothing is written', async () => {
  await reading(0.96);
  expect(stored()).toBeNull();
  expect(quotaStopMessage('subscription')).toBeNull();
});

test('at the stop threshold the throttle is armed first, then the state file names the route', async () => {
  exempt = ['track-human', 'backend-human'];
  await reading(0.97);
  expect(activated).toEqual([{ route: 'subscription', entry: {
    provider: 'anthropic', window: 'five_hour', utilization: 0.97, threshold: 0.97, resetsAt: RESET,
  } }]);
  expect(stored()).toEqual({
    routes: { subscription: { provider: 'anthropic', window: 'five_hour', utilization: 0.97, threshold: 0.97, resetsAt: RESET } },
    exempt: ['backend-human', 'track-human'],
  });
  expect(quotaStopMessage('subscription')).toMatch(/subscription five-hour window is at 97%/);
  expect(quotaStopMessage('school')).toBeNull();
});

test('an account without a stop threshold never stops', async () => {
  await reading(1, 'school');
  expect(stored()).toBeNull();
  expect(activated).toEqual([]);
});

test('the reset clears the stop and removes the file', async () => {
  await reading(0.99);
  expect(stored()).not.toBeNull();
  now = RESET * 1000;
  await refreshQuotaStop();
  expect(stored()).toBeNull();
  expect(quotaStopMessage('subscription')).toBeNull();
});

test('a newer reading in the next window lifts the stop', async () => {
  await reading(0.99);
  now += 60_000;
  await reading(0.02, 'subscription', RESET + 18_000);
  expect(stored()).toBeNull();
});

test('the exemption list follows the live runs while a stop holds', async () => {
  await reading(0.98);
  exempt = ['track-new'];
  await refreshQuotaStop();
  expect(stored().exempt).toEqual(['track-new']);
});

test('a released account is not stopped, and the stop returns when the release is taken back', async () => {
  let saved: unknown[] = [];
  await initQuotaOverrides({ persistence: { load: async () => [], save: async (items) => { saved = items; } }, now: () => now });
  await reading(0.98);
  expect(stored()?.routes.subscription).toBeDefined();
  await grantQuotaOverride('anthropic', 'subscription', RESET);
  expect(saved).toHaveLength(1);
  await refreshQuotaStop();
  expect(stored()).toBeNull();
  await reading(0.99);
  expect(stored()).toBeNull();
  await revokeQuotaOverride('anthropic', 'subscription');
  await refreshQuotaStop();
  expect(stored()?.routes.subscription.utilization).toBe(0.99);
});

test('a throttle cleared while the stop stands is armed again', async () => {
  await reading(0.98);
  active.delete('subscription');
  await refreshQuotaStop();
  expect(active.has('subscription')).toBe(true);
  expect(stored()?.routes.subscription).toBeDefined();
});

test('a window whose switch is off has no stop', async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    subscription: { windows: [{ type: 'five_hour', enabled: false, stopThreshold: 0.9 }] },
  } } } });
  await reading(0.99);
  expect(stored()).toBeNull();
});

test('no stop is published when the throttle cannot be armed', async () => {
  failActivation = true;
  await reading(0.99);
  expect(stored()).toBeNull();
  failActivation = false;
  await refreshQuotaStop();
  expect(stored()?.routes.subscription).toBeDefined();
});

test('init removes a state file left by an earlier server', async () => {
  disposeQuotaStop();
  mkdirSync(path.dirname(QUOTA_STOP_FILE), { recursive: true });
  writeFileSync(QUOTA_STOP_FILE, '{"routes":{"subscription":{}},"exempt":[]}');
  await boot();
  expect(stored()).toBeNull();
});

test('CLI rate-limit events feed the five-hour reading of their route', async () => {
  observeQuotaStopRateLimit({
    status: 'allowed', rateLimitType: 'five_hour', resetsAt: RESET,
    unifiedWindows: { five_hour: { utilization: 0.97, resetsAt: RESET }, seven_day: { utilization: 0.99, resetsAt: RESET + 9999 } },
  }, { provider: 'anthropic', displayName: 'Anthropic', mode: 'subscription' });
  observeQuotaStopRateLimit({ rateLimitType: 'five_hour', utilization: 1, resetsAt: RESET },
    { provider: 'openai-codex', displayName: 'Codex', mode: 'subscription' });
  await flushQuotaStop();
  expect(stored()?.routes.subscription.utilization).toBe(0.97);
});

test('live usage rows feed the reading; stale and metered rows do not', async () => {
  const row = (overrides: Partial<ProviderUsage>): ProviderUsage => ({
    provider: 'anthropic', route: 'subscription', billing: 'subscription', displayName: 'Claude', modes: [],
    observedAt: now / 1000, freshness: 'live', windows: [{ type: 'five_hour', utilization: 0.98, resetsAt: RESET }],
    ...overrides,
  });
  observeQuotaStopUsage([row({ freshness: 'stale' }), row({ billing: 'api' })]);
  await flushQuotaStop();
  expect(stored()).toBeNull();
  observeQuotaStopUsage([row({})]);
  await flushQuotaStop();
  expect(stored()?.routes.subscription.utilization).toBe(0.98);
});

test('personRunKeys: a person\'s own runs and the subagents under them, not automatic ones', () => {
  const run = (overrides: Partial<RunningExecution>): RunningExecution => ({
    channel: 'web:x', registryKey: Math.random().toString(), executionId: null, kind: null, kill: () => true,
    startTime: 0, backend: 'claude', ...overrides,
  });
  expect(personRunKeys([
    run({ trackSessionId: 'human', backendSessionId: 'human-b', quotaPurpose: 'human' }),
    run({ trackSessionId: 'auto', backendSessionId: 'auto-b', quotaPurpose: 'automatic' }),
    run({ trackSessionId: 'child-h', subagent: true, quotaPurpose: 'automatic', ownerSessionId: 'human' }),
    run({ trackSessionId: 'child-a', subagent: true, quotaPurpose: 'automatic', ownerSessionId: 'auto' }),
    run({ trackSessionId: 'orphan', subagent: true, quotaPurpose: 'automatic' }),
    run({ trackSessionId: 'legacy' }),
  ])).toEqual(['child-h', 'human', 'human-b']);
});
