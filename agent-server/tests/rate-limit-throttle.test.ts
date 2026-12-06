import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { importFreshWithReset } from './helpers/fresh-module.js';
import { MockAdapter } from '../src/platform/testing.js';
import { CONFIG_DIR } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';

function makePersistenceStub(initial: any = null) {
  let savedState: any = initial;
  return {
    save(state: any) { savedState = state; return Promise.resolve(); },
    load() { return Promise.resolve(savedState); },
    /** Test helper: get raw saved state */
    getSaved() { return savedState; },
  };
}

/** A persisted Anthropic throttle with one five-hour window. */
function persistedAnthropic(resetsAt: number, activatedAt: number, modes: string[]) {
  return {
    providers: [{
      provider: 'anthropic', displayName: 'Anthropic', modes,
      windows: [{ type: 'five_hour', utilization: null, resetsAt, activatedAt }],
    }],
  };
}

function makeAdapterStub() {
  return new MockAdapter({ adminChannel: 'mock-admin' });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function throttleQueries(mod: any, provider: string, mode: string) {
  return {
    isThrottled: mod.isThrottled(),
    provider: mod.isProviderRateLimited(provider),
    usage: mod.isProviderUsageRateLimited(provider),
    providerMode: mod.isProviderModeRateLimited(provider, mode),
    providers: mod.getThrottleState().providers,
  };
}

// Production module owns a 5-min setTimeout (`_resumeTimer`), so its reset is registered on the
// test (importFreshWithReset) rather than written as the test's last line.
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');

async function freshModuleWithCleanup(t: { onTestFinished: (fn: () => unknown) => void }) {
  const mod = await importFreshWithReset<typeof import('../src/domain/costs/rate-limit-throttle.js')>(
    t, new URL('../src/domain/costs/rate-limit-throttle.js', import.meta.url),
  );
  t.onTestFinished(() => {
    resetSettingsForTests();
    rmSync(SETTINGS_FILE, { force: true });
  });
  // vitest does not auto-restore fake timers; no-op when a test never faked them.
  t.onTestFinished(() => vi.useRealTimers());
  return mod;
}

test('handleRateLimitEvent is no-op before init', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.99, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), false);
});

test('activates on seven_day with utilization ≥ 0.95', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'seven_day', utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), true);
  const state = mod.getThrottleState();
  assert.deepEqual(state.providers[0].windows.map((w) => w.type), ['seven_day']);
});

test('ignores seven_day below threshold (0.94)', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'seven_day', utilization: 0.94, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), false);
});

test('activates on seven_day at exactly 0.95 (boundary)', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'seven_day', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), true);
});

test('unknown rateLimitType falls back to default threshold 0.90', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'unknown_type', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), true);
});

test('five_hour at 0.89 still ignored (below 0.90 threshold)', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.89, resetsAt: Math.floor(Date.now() / 1000) + 300 });
  assert.equal(mod.isThrottled(), false);
});

test('ignores events without resetsAt', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.99 });
  assert.equal(mod.isThrottled(), false);
});

test('a rejection without utilization activates its route at full utilization', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const reset = Math.floor(Date.now() / 1000) + 300;

  await mod.handleRateLimitEvent(
    { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset },
    { provider: 'anthropic', displayName: 'Anthropic', mode: 'school' },
  );

  assert.equal(mod.isProviderRateLimited('anthropic', 'school'), true);
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'subscription'), false);
  const window = mod.getThrottleState().providers[0].windows[0];
  assert.deepEqual([window.utilization, window.resetsAt], [1, reset]);
});

test('a rejection still respects a disabled window policy', async (t) => {
  await updateSettings({ providerRateLimits: { anthropic: { enabled: false } } } as any);
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);

  await mod.handleRateLimitEvent(
    { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 300 },
    { provider: 'anthropic', displayName: 'Anthropic', mode: 'school' },
  );

  assert.equal(mod.isThrottled(), false);
});

test('activates throttle and persists state', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);

  const resetSec = Math.floor(Date.now() / 1000) + 300;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.96, resetsAt: resetSec });

  assert.equal(mod.isThrottled(), true);
  assert.equal(adapter.posted.length, 1);

  const state = mod.getThrottleState();
  assert.equal(state.providers[0].windows[0].resetsAt, resetSec);
  assert.deepEqual(state.providers[0].modes, []);

  // Verify persistence saved the state
  const saved = persistence.getSaved();
  assert.ok(saved);
  assert.equal(saved.providers[0].windows[0].resetsAt, resetSec);
  assert.deepEqual(saved.providers[0].modes, []);
  assert.deepEqual(saved.providers[0].windows.map((w: any) => w.type), ['five_hour']);
});

test('extends timer on later resetsAt while already throttled', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);

  const baseReset = Math.floor(Date.now() / 1000) + 300;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.95, resetsAt: baseReset });
  assert.equal(mod.isThrottled(), true);

  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.97, resetsAt: baseReset + 600 });
  assert.equal(mod.isThrottled(), true);
  assert.equal(mod.getThrottleState().providers[0].windows[0].resetsAt, baseReset + 600);

  // Persisted provider window updated
  const saved = persistence.getSaved();
  assert.ok(saved);
  assert.equal(saved.providers[0].windows[0].resetsAt, baseReset + 600);
});

test('does not extend timer on earlier resetsAt', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);

  const baseReset = Math.floor(Date.now() / 1000) + 600;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.95, resetsAt: baseReset });

  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.96, resetsAt: baseReset - 300 });
  assert.equal(mod.getThrottleState().providers[0].windows[0].resetsAt, baseReset);
});

test('initRateLimitThrottle recovers expired throttle on restart', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub(persistedAnthropic(Math.floor(Date.now() / 1000) - 600, Date.now() - 3600000, ['plan']));
  const adapter = makeAdapterStub();

  await mod.initRateLimitThrottle(adapter, persistence as any);

  // Throttle metadata cleared
  assert.equal(persistence.getSaved(), null);
  assert.equal(mod.isThrottled(), false);
});

test('initRateLimitThrottle recovers active throttle on restart', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const futureReset = Math.floor(Date.now() / 1000) + 600;
  const persistence = makePersistenceStub(persistedAnthropic(futureReset, Date.now() - 60000, ['plan', 'api']));
  const adapter = makeAdapterStub();

  await mod.initRateLimitThrottle(adapter, persistence as any);

  // Throttle should be restored with modes
  assert.equal(mod.isThrottled(), true);
  // Stored before routes: one entry for both routes, now split into one entry per route.
  const providers = mod.getThrottleState().providers;
  assert.equal(providers[0].windows[0].resetsAt, futureReset);
  assert.deepEqual(providers.map((p: any) => [p.route, p.modes]), [['api', ['api']], ['plan', ['plan']]]);
  assert.ok(mod.isProviderModeRateLimited('anthropic', 'plan'));
  assert.ok(mod.isProviderModeRateLimited('anthropic', 'api'));
});

test('onResume fires once when the resume timer clears the throttle', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  let resumeCount = 0;
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any, () => { resumeCount++; });

  const resetSec = Math.floor(Date.now() / 1000) + 1;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.96, resetsAt: resetSec });
  assert.equal(mod.isThrottled(), true);
  assert.equal(resumeCount, 0);

  // Advance past resetsAt + RESUME_BUFFER_MS so the resume timer fires.
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(resumeCount, 1);
  assert.equal(mod.isThrottled(), false);
});

test('onResume fires when an expired throttle is recovered on restart', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  let resumeCount = 0;
  const persistence = makePersistenceStub(persistedAnthropic(Math.floor(Date.now() / 1000) - 600, Date.now() - 3600000, ['plan']));
  const adapter = makeAdapterStub();

  await mod.initRateLimitThrottle(adapter, persistence as any, () => { resumeCount++; });

  assert.equal(mod.isThrottled(), false);
  assert.equal(resumeCount, 1);
});

test('onResume does NOT fire immediately when an active throttle is recovered', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  let resumeCount = 0;
  const futureReset = Math.floor(Date.now() / 1000) + 600;
  const persistence = makePersistenceStub(persistedAnthropic(futureReset, Date.now() - 60000, ['plan']));
  const adapter = makeAdapterStub();

  await mod.initRateLimitThrottle(adapter, persistence as any, () => { resumeCount++; });

  assert.equal(mod.isThrottled(), true);
  assert.equal(resumeCount, 0);
});

test('persistence roundtrip with modes', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);

  // Activate with modes
  const resetSec = Math.floor(Date.now() / 1000) + 300;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.95, resetsAt: resetSec }, 'plan');
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.97, resetsAt: resetSec + 600 }, 'api');

  const saved1 = persistence.getSaved();
  assert.deepEqual(saved1.providers.flatMap((p: any) => p.modes).sort(), ['api', 'plan']);
  assert.deepEqual([...new Set(saved1.providers.flatMap((p: any) => p.windows.map((w: any) => w.type)))], ['five_hour']);
  assert.equal(Math.max(...saved1.providers.flatMap((p: any) => p.windows.map((w: any) => w.resetsAt))), resetSec + 600);

  // Create a fresh module and test recovery from persisted state
  const mod2 = await freshModuleWithCleanup(t);
  const persistence2 = makePersistenceStub(persistence.getSaved());
  const adapter2 = makeAdapterStub();
  await mod2.initRateLimitThrottle(adapter2, persistence2 as any);

  assert.equal(mod2.isThrottled(), true);
  assert.deepEqual(
    mod2.getThrottleState().providers.map((p) => [p.provider, p.modes, p.windows.map((w) => [w.type, w.resetsAt])]),
    [
      ['api', ['api'], [['five_hour', resetSec + 600]]],
      ['plan', ['plan'], [['five_hour', resetSec]]],
    ],
  );
  assert.ok(mod2.isProviderModeRateLimited('plan', 'plan'));
  assert.ok(mod2.isProviderModeRateLimited('api', 'api'));
});

test('cross-type extension: seven_day extends five_hour resetsAt', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  await mod.initRateLimitThrottle(adapter, persistence as any);

  const fiveHourReset = Math.floor(Date.now() / 1000) + 300;
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.95, resetsAt: fiveHourReset });
  assert.equal(mod.isThrottled(), true);

  // seven_day with later resetsAt should extend and track both types
  const sevenDayReset = fiveHourReset + 3600;
  await mod.handleRateLimitEvent({ rateLimitType: 'seven_day', utilization: 0.99, resetsAt: sevenDayReset });
  assert.deepEqual(
    mod.getThrottleState().providers[0].windows.map((w) => [w.type, w.resetsAt]),
    [['five_hour', fiveHourReset], ['seven_day', sevenDayReset]],
  );
});

test('tracks two providers with independent windows and persists provider records', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence as any);
  const now = Math.floor(Date.now() / 1000);

  await mod.handleRateLimitEvent(
    { rateLimitType: 'seven_day', utilization: 0.97, resetsAt: now + 600 },
    { provider: 'anthropic', displayName: 'Anthropic', mode: 'plan' } as any,
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.96, resetsAt: now + 120 },
    { provider: 'openai-codex', displayName: 'OpenAI', mode: 'subscription' } as any,
  );

  const state = mod.getThrottleState() as any;
  assert.deepEqual(state.providers.map((p: any) => p.provider).sort(), ['anthropic', 'openai-codex']);
  assert.equal(state.providers.find((p: any) => p.provider === 'anthropic').windows[0].resetsAt, now + 600);
  assert.equal(state.providers.find((p: any) => p.provider === 'openai-codex').windows[0].resetsAt, now + 120);
  assert.ok(mod.isProviderModeRateLimited('anthropic', 'plan'));
  assert.ok(mod.isProviderModeRateLimited('openai-codex', 'subscription'));
  assert.equal(persistence.getSaved().providers.length, 2);
});

test('pending failed real activation keeps the committed view and timer', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T12:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const adapter = makeAdapterStub();
  const cleared: string[][] = [];
  const saveStarted = deferred();
  const saveResult = deferred();
  let saved: any = null;
  let saveCalls = 0;
  const persistence = {
    load: async () => null,
    save: async (state: any) => {
      saveCalls++;
      if (saveCalls === 2) { saveStarted.resolve(); await saveResult.promise; }
      saved = structuredClone(state);
    },
  };
  await mod.initRateLimitThrottle(adapter, persistence, (providers) => { cleared.push(providers); });
  const now = Math.floor(Date.now() / 1000);
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 1 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'plan' },
  );
  const committed = throttleQueries(mod, 'provider-b', 'api');
  const activation = mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 60 },
    { provider: 'provider-b', displayName: 'Provider B', mode: 'api' },
  );
  await saveStarted.promise;

  assert.deepEqual(throttleQueries(mod, 'provider-b', 'api'), committed);
  assert.deepEqual(saved.providers, committed.providers);
  const rejected = assert.rejects(activation, /real limit save failed/);
  saveResult.reject(new Error('real limit save failed'));
  await rejected;
  assert.deepEqual(throttleQueries(mod, 'provider-b', 'api'), committed);

  await vi.advanceTimersByTimeAsync(6_001);
  assert.equal(mod.getThrottleState().providers.length, 0);
  assert.equal(saved, null);
  assert.deepEqual(cleared, [['provider-a::plan']]);
});

test('pending failed expiry retains the committed view and retries without publishing ready', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T13:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const adapter = makeAdapterStub();
  const cleared: string[][] = [];
  const saveStarted = deferred();
  const saveResult = deferred();
  let changes = 0;
  let saved: any = null;
  let saveCalls = 0;
  const persistence = {
    load: async () => null,
    save: async (state: any) => {
      saveCalls++;
      if (saveCalls === 2) { saveStarted.resolve(); await saveResult.promise; }
      saved = structuredClone(state);
    },
  };
  await mod.initRateLimitThrottle(adapter, persistence,
    (providers) => { cleared.push(providers); }, () => { changes++; });
  const now = Math.floor(Date.now() / 1000);
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 1 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );
  const committed = throttleQueries(mod, 'provider-a', 'api');
  const activeState = structuredClone(saved);
  const activationNotices = adapter.posted.length;

  await vi.advanceTimersByTimeAsync(6_000);
  await saveStarted.promise;
  assert.deepEqual(throttleQueries(mod, 'provider-a', 'api'), committed);
  assert.deepEqual(saved, activeState);
  assert.deepEqual([cleared, changes, adapter.posted.length], [[], 1, activationNotices]);
  saveResult.reject(new Error('expiry save failed'));
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(saveCalls, 2);

  await vi.advanceTimersByTimeAsync(4_999);
  assert.equal(saveCalls, 2);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual([saveCalls, saved], [3, null]);
  assert.equal(mod.getThrottleState().providers.length, 0);
  assert.deepEqual([cleared, changes, adapter.posted.length],
    [[['provider-a::api']], 2, activationNotices + 1]);
});

test('stale queued expiry cannot bypass the persistence retry delay', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T14:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const writerStarted = deferred();
  const writerResult = deferred();
  const cleared: string[][] = [];
  const saveTimes: number[] = [];
  let saved: any = null;
  const persistence = {
    load: async () => null,
    save: async (state: any) => {
      saveTimes.push(Date.now());
      if (saveTimes.length === 2) { writerStarted.resolve(); await writerResult.promise; }
      if (saveTimes.length === 3) throw new Error('expiry save failed');
      saved = structuredClone(state);
    },
  };
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence,
    (providers) => { cleared.push(providers); });
  const now = Math.floor(Date.now() / 1000);
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 1 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );
  const writer = mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 60 },
    { provider: 'provider-b', displayName: 'Provider B', mode: 'api' },
  );
  await writerStarted.promise;
  await vi.advanceTimersByTimeAsync(6_000);
  writerResult.resolve();
  await writer;
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(saveTimes.length, 3);

  await vi.advanceTimersByTimeAsync(4_999);
  assert.equal(saveTimes.length, 3);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(saveTimes.length, 4);
  assert.ok(saveTimes[3] - saveTimes[2] >= 5_000);
  assert.deepEqual(mod.getThrottleState().providers.map((p) => p.provider), ['provider-b']);
  assert.deepEqual(saved.providers.map((p: any) => p.provider), ['provider-b']);
  assert.deepEqual(cleared, [['provider-a::api']]);
});

test('expires providers independently and reports each provider as soon as it clears', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-27T20:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const cleared: string[][] = [];
  let changes = 0;
  await mod.initRateLimitThrottle(
    makeAdapterStub(),
    persistence as any,
    (providers: string[]) => { cleared.push(providers); },
    () => { changes++; },
  );
  const now = Math.floor(Date.now() / 1000);

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 1 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'shared' } as any,
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 60 },
    { provider: 'provider-b', displayName: 'Provider B', mode: 'shared' } as any,
  );

  await vi.advanceTimersByTimeAsync(7_000);
  const midway = mod.getThrottleState() as any;
  assert.deepEqual(midway.providers.map((p: any) => p.provider), ['provider-b']);
  assert.equal(mod.isProviderModeRateLimited('provider-a', 'shared'), false);
  assert.equal(mod.isProviderModeRateLimited('provider-b', 'shared'), true);
  assert.deepEqual(cleared, [['provider-a::shared']]);

  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal((mod.getThrottleState() as any).providers.length, 0);
  assert.deepEqual(cleared, [['provider-a::shared'], ['provider-b::shared']]);
  assert.ok(changes >= 4, 'activation + each provider expiry should publish changes');
});

test('does not report a provider ready until all of its window types clear', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-27T21:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const cleared: string[][] = [];
  await mod.initRateLimitThrottle(
    makeAdapterStub(),
    makePersistenceStub() as any,
    (providers: string[]) => { cleared.push(providers); },
  );
  const now = Math.floor(Date.now() / 1000);
  const source = { provider: 'provider-a', displayName: 'Provider A', mode: 'shared' } as any;

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: now + 1 },
    source,
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'seven_day', utilization: 0.99, resetsAt: now + 60 },
    source,
  );

  await vi.advanceTimersByTimeAsync(7_000);
  assert.deepEqual(cleared, []);
  assert.equal((mod.getThrottleState() as any).providers[0].windows.length, 1);

  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(cleared, [['provider-a::shared']]);
});

test('provider-aware mode gates do not collide when providers share a mode name', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const reset = Math.floor(Date.now() / 1000) + 300;

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: reset },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'shared' } as any,
  );

  assert.equal(mod.isProviderModeRateLimited('provider-a', 'shared'), true);
  assert.equal(mod.isProviderModeRateLimited('provider-b', 'shared'), false);
  assert.equal(mod.isProviderModeRateLimited('provider-a', 'other'), false);
});

test('provider policies resolve exact window overrides before legacy provider fallback', async (t) => {
  await updateSettings({
    providerRateLimits: {
      'provider-a': {
        enabled: false,
        threshold: 0.99,
        windows: [
          { type: 'five_hour', enabled: true, threshold: 0.8 },
          { type: 'model_scoped', label: 'Sonnet', enabled: false },
          { type: 'model_scoped', label: 'Opus', enabled: true },
        ],
      },
    },
  });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const now = Math.floor(Date.now() / 1000);
  const source = { provider: 'provider-a', displayName: 'Provider A', mode: 'shared' };

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.85, resetsAt: now + 300 },
    source,
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'model_scoped', rateLimitLabel: 'Sonnet', utilization: 0.99, resetsAt: now + 300 },
    source,
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'model_scoped', rateLimitLabel: 'Opus', utilization: 0.91, resetsAt: now + 600 },
    source,
  );

  const windows = mod.getThrottleState().providers[0].windows.map((window) => [window.type, window.label]);
  assert.deepEqual(windows, [['five_hour', undefined], ['model_scoped', 'Opus']]);
  assert.equal(mod.isProviderUsageRateLimited('provider-a'), true);
});

test('each account follows its own window policy, else the provider-wide one', async (t) => {
  await updateSettings({
    providerRateLimits: {
      anthropic: {
        windows: [{ type: 'five_hour', enabled: true, threshold: 0.8 }],
        accounts: { work: { windows: [{ type: 'five_hour', enabled: false }] } },
      },
    },
  });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const now = Math.floor(Date.now() / 1000);
  const event = { rateLimitType: 'five_hour', utilization: 0.85, resetsAt: now + 300 };

  await mod.handleRateLimitEvent(event, { provider: 'anthropic', displayName: 'Anthropic', mode: 'work' });
  await mod.handleRateLimitEvent(event, { provider: 'anthropic', displayName: 'Anthropic', mode: 'subscription' });

  assert.equal(mod.isProviderModeRateLimited('anthropic', 'work'), false);
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'subscription'), true);
});

test('the throttle holds from the lower of the soft and stop thresholds and releases below it', async (t) => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    work: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.99, stopThreshold: 0.97 }] },
    school: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8, stopThreshold: 0.92 }] },
  } } } });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const resetsAt = Math.floor(Date.now() / 1000) + 300;
  const source = (mode: string) => ({ provider: 'anthropic', displayName: 'Anthropic', mode });

  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.9, resetsAt }, source('work'));
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'work'), false);
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.97, resetsAt }, source('work'));
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'work'), true);
  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.81, resetsAt }, source('school'));
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'school'), true);

  await mod.releaseRecoveredQuota('anthropic', [{ type: 'five_hour', utilization: 0.96 }], 'work');
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'work'), false);
});

test('disabled quota policy ignores new usage windows while outage windows still activate', async (t) => {
  await updateSettings({ providerRateLimits: { 'provider-a': { enabled: false } } });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const now = Math.floor(Date.now() / 1000);

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.99, resetsAt: now + 300 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );
  assert.equal(mod.isProviderUsageRateLimited('provider-a'), false);

  await mod.activateOutageWindow('provider-a', 60_000);
  assert.equal(mod.isProviderRateLimited('provider-a'), true);
  assert.deepEqual(mod.getThrottleState().providers[0].windows.map((window) => window.type), ['outage']);
});

test('groups multiple active window identities under one provider and upserts model labels exactly', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence as any);
  const now = Math.floor(Date.now() / 1000);
  const source = { provider: 'anthropic', displayName: 'Anthropic', mode: 'plan' } as any;

  await mod.handleRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.91, resetsAt: now + 300 }, source);
  await mod.handleRateLimitEvent({ rateLimitType: 'model_scoped', rateLimitLabel: 'Sonnet', utilization: 0.96, resetsAt: now + 900 }, source);
  await mod.handleRateLimitEvent({ rateLimitType: 'model_scoped', rateLimitLabel: 'Opus', utilization: 0.97, resetsAt: now + 1_200 }, source);
  await mod.handleRateLimitEvent({ rateLimitType: 'model_scoped', rateLimitLabel: 'Sonnet', utilization: 0.98, resetsAt: now + 1_500 }, source);

  const provider = (mod.getThrottleState() as any).providers[0];
  assert.equal(provider.provider, 'anthropic');
  assert.deepEqual(provider.modes, ['plan']);
  assert.deepEqual(provider.windows.map((w: any) => [w.type, w.label, w.resetsAt]), [
    ['five_hour', undefined, now + 300],
    ['model_scoped', 'Opus', now + 1_200],
    ['model_scoped', 'Sonnet', now + 1_500],
  ]);
  assert.deepEqual(persistence.getSaved().providers[0].windows.map((w: any) => [w.type, w.label]), [
    ['five_hour', undefined],
    ['model_scoped', 'Opus'],
    ['model_scoped', 'Sonnet'],
  ]);
});

test('a persisted record without providers restores no throttle', async (t) => {
  const persistence = makePersistenceStub({ resetsAt: Math.floor(Date.now() / 1000) + 600, activatedAt: Date.now(), modes: ['plan'] });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence as any);

  assert.equal(mod.isThrottled(), false);
  assert.equal(persistence.getSaved(), null);
});

function assertOutageActivation(mod: any, persistence: any): void {
  const provider = mod.getThrottleState().providers[0];
  assert.equal(provider.provider, 'provider-a');
  assert.deepEqual(provider.modes, []);
  assert.equal(provider.windows[0].type, 'outage');
  assert.equal(provider.windows[0].utilization, null);
  assert.equal(provider.windows[0].resetsAt * 1000, Date.now() + 5 * 60_000);
  assert.equal(mod.isProviderModeRateLimited('provider-a', 'api'), true);
  assert.equal(mod.isProviderModeRateLimited('provider-a', 'subscription'), true);
  assert.equal(mod.isProviderModeRateLimited('provider-b', 'api'), false);
  assert.equal(persistence.getSaved().providers[0].windows[0].type, 'outage');
}

test('synthetic outage is provider-wide, persisted, distinct, and expires on schedule', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T10:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const adapter = makeAdapterStub();
  const cleared: string[][] = [];
  await mod.initRateLimitThrottle(
    adapter, persistence as any,
    (providers: string[]) => { cleared.push(providers); },
  );

  await mod.activateOutageWindow('provider-a', 5 * 60_000);
  assertOutageActivation(mod, persistence);
  await vi.advanceTimersByTimeAsync(5 * 60_000);

  assert.deepEqual(cleared, [['provider-a']]);
  assert.equal(mod.getThrottleState().providers.length, 0);
  assert.equal(persistence.getSaved(), null);
});

test('failed outage save does not erase a concurrent real limit update', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  let saved: any = null;
  let saveCalls = 0;
  let rejectOutageSave!: (error: Error) => void;
  let markOutageSaveStarted!: () => void;
  const outageSaveStarted = new Promise<void>((resolve) => { markOutageSaveStarted = resolve; });
  const blockedOutageSave = new Promise<void>((_, reject) => { rejectOutageSave = reject; });
  const persistence = {
    load: async () => null,
    save: async (state: any) => {
      saveCalls++;
      if (saveCalls === 1) {
        markOutageSaveStarted();
        await blockedOutageSave;
        return;
      }
      saved = structuredClone(state);
    },
  };
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence);

  const outage = mod.activateOutageWindow('provider-a', 5 * 60_000);
  const outageRejected = assert.rejects(outage, /outage save failed/);
  await outageSaveStarted;
  const realLimit = mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );
  rejectOutageSave(new Error('outage save failed'));
  await outageRejected;
  await realLimit;

  const provider = mod.getThrottleState().providers[0];
  assert.equal(provider.provider, 'provider-a');
  assert.deepEqual(provider.windows.map((window) => window.type), ['five_hour']);
  assert.deepEqual(saved.providers[0].windows.map((window: any) => window.type), ['five_hour']);
});

test('nullable outage provider uses the legacy all-providers fallback', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T11:00:00.000Z'));
  const mod = await freshModuleWithCleanup(t);
  const cleared: string[][] = [];
  await mod.initRateLimitThrottle(
    makeAdapterStub(),
    makePersistenceStub() as any,
    (providers: string[]) => { cleared.push(providers); },
  );

  await mod.activateOutageWindow(null, 60_000);

  assert.equal(mod.getThrottleState().providers[0].provider, 'unknown');
  assert.equal(mod.isProviderRateLimited(null), true);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(cleared, [['unknown']]);
  assert.equal(mod.isProviderRateLimited(null), false);
});

// ── clearThrottle: manual early release ──────────────────────────────

async function throttledModule(
  t: { onTestFinished: (fn: () => unknown) => void },
  adapter: any = makeAdapterStub(),
  onResume?: (providers: string[]) => void,
) {
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(adapter, makePersistenceStub() as any, onResume);
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );
  await mod.handleRateLimitEvent(
    { rateLimitType: 'seven_day', utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
    { provider: 'provider-b', displayName: 'Provider B', mode: 'api' },
  );
  return mod;
}

test('clearThrottle removes one provider and resumes only it', async (t) => {
  const cleared: string[][] = [];
  const mod = await throttledModule(t, makeAdapterStub(), (providers) => cleared.push(providers));
  assert.equal(mod.isThrottled(), true);

  const result = await mod.clearThrottle('provider-a');

  assert.deepEqual(result.cleared.map((c: any) => c.provider), ['provider-a']);
  assert.deepEqual(result.cleared[0].types, ['five_hour']);
  assert.equal(mod.isProviderRateLimited('provider-a'), false);
  assert.equal(mod.isProviderRateLimited('provider-b'), true);
  assert.deepEqual(cleared, [['provider-a::api']]);
});

test('clearThrottle without provider clears every provider', async (t) => {
  const cleared: string[][] = [];
  const mod = await throttledModule(t, makeAdapterStub(), (providers) => cleared.push(providers));

  const result = await mod.clearThrottle();

  assert.deepEqual(result.cleared.map((c: any) => c.provider).sort(), ['provider-a', 'provider-b']);
  assert.equal(mod.isThrottled(), false);
  assert.deepEqual(cleared, [['provider-a::api', 'provider-b::api']]);
});

test('clearThrottle clears an outage window and persists empty state', async (t) => {
  const persistence = makePersistenceStub();
  const cleared: string[][] = [];
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), persistence as any, (providers) => cleared.push(providers));
  await mod.activateOutageWindow('provider-a', 10 * 60_000);
  assert.equal(mod.isProviderRateLimited('provider-a'), true);

  const result = await mod.clearThrottle('provider-a');

  assert.deepEqual(result.cleared[0].types, ['outage']);
  assert.equal(mod.isThrottled(), false);
  assert.deepEqual(cleared, [['provider-a']]);
  assert.equal(persistence.getSaved(), null);
});

test('clearThrottle on an unknown provider is a no-op', async (t) => {
  const adapter = makeAdapterStub();
  const mod = await throttledModule(t, adapter);

  const result = await mod.clearThrottle('provider-nope');

  assert.deepEqual(result.cleared, []);
  assert.equal(mod.isThrottled(), true);
  assert.equal(adapter.posted.length, 2); // only the two activation notices
});

test('clearThrottle cancels the pending resume timer', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-07-29T11:00:00.000Z'));
  const cleared: string[][] = [];
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any, (providers) => cleared.push(providers));
  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );

  await mod.clearThrottle('provider-a');
  // Advance past the original window reset — the timer must have been cancelled.
  await vi.advanceTimersByTimeAsync(600_000);

  assert.deepEqual(cleared, [['provider-a::api']]);
  assert.equal(mod.isThrottled(), false);
});

test('activation notice carries a resume-now button with the provider value', async (t) => {
  const adapter = makeAdapterStub();
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(adapter, makePersistenceStub() as any);

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );

  const notice = adapter.posted.find((post: any) => post.content.text.includes('throttle activated'));
  assert.ok(notice, 'activation notice posted');
  assert.deepEqual(notice.actions, [
    { type: 'button', text: 'Resume now', actionId: 'rate-limit:clear', value: 'provider-a::api', style: 'primary' },
  ]);
});

test('notice actions extend the activation notice after resume-now', async (t) => {
  const adapter = makeAdapterStub();
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(adapter, makePersistenceStub() as any);
  const extra = { type: 'button' as const, text: 'Reset Codex', actionId: 'cmd:usage:reset', value: '' };
  const asked: (string | undefined)[][] = [];
  mod.setRateLimitNoticeActions(async (provider, route, windowType) => {
    asked.push([provider, route, windowType]);
    return provider === 'openai-codex' ? [extra] : [];
  });

  await mod.handleRateLimitEvent(
    { rateLimitType: 'codex_primary', utilization: 0.99, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
  );

  const notice = adapter.posted.find((post: any) => post.content.text.includes('throttle activated'));
  assert.deepEqual(notice?.actions.map((action: any) => action.actionId), ['rate-limit:clear', 'cmd:usage:reset']);
  assert.deepEqual(asked, [['openai-codex', 'openai-codex', 'codex_primary']]);
});

test('a failing notice-action resolver still posts the notice with resume-now', async (t) => {
  const adapter = makeAdapterStub();
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(adapter, makePersistenceStub() as any);
  mod.setRateLimitNoticeActions(async () => { throw new Error('store unreadable'); });

  await mod.handleRateLimitEvent(
    { rateLimitType: 'five_hour', utilization: 0.95, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    { provider: 'provider-a', displayName: 'Provider A', mode: 'api' },
  );

  const notice = adapter.posted.find((post: any) => post.content.text.includes('throttle activated'));
  assert.deepEqual(notice?.actions.map((action: any) => action.actionId), ['rate-limit:clear']);
});

test('a fresh reading below threshold releases the quota throttle and resumes work', async (t) => {
  const adapter = makeAdapterStub();
  const mod = await freshModuleWithCleanup(t);
  const persistence = makePersistenceStub();
  const resumed: string[][] = [];
  await mod.initRateLimitThrottle(adapter, persistence as any, (providers) => { resumed.push(providers); });
  const resetsAt = Math.floor(Date.now() / 1000) + 600_000;
  await mod.handleRateLimitEvent(
    { rateLimitType: 'codex_primary', utilization: 0.99, resetsAt },
    { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
  );

  assert.equal(await mod.releaseRecoveredQuota('openai-codex', [{ type: 'codex_primary', utilization: 0.95 }]), false);
  assert.equal(mod.isProviderRateLimited('openai-codex'), true, 'still above the 90% default threshold');

  assert.equal(await mod.releaseRecoveredQuota('openai-codex', [{ type: 'codex_primary', utilization: 0 }]), true);
  assert.equal(mod.isProviderRateLimited('openai-codex'), false);
  assert.equal(persistence.getSaved(), null);
  assert.deepEqual(resumed, [['openai-codex::openai-codex']]);
  assert.ok(adapter.posted.some((post: any) => post.content.text.includes('OpenAI Codex rate limit throttle cleared')));
});

test('a label names only model-scoped windows, so a labelled reading and policy match the plain window', async (t) => {
  await updateSettings({
    providerRateLimits: { anthropic: { windows: [{ type: 'seven_day_overage_included', label: 'Fable', enabled: true, threshold: 0.5 }] } },
  });
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  const source = { provider: 'anthropic', displayName: 'Anthropic', mode: 'plan' };
  await mod.handleRateLimitEvent(
    { rateLimitType: 'seven_day_overage_included', utilization: 0.6, resetsAt: Math.floor(Date.now() / 1000) + 600 },
    source,
  );
  assert.equal(mod.isProviderRateLimited('anthropic'), true, 'the labelled 50% policy applies');

  const reading = { type: 'seven_day_overage_included', label: 'Fable', utilization: 0.4 };
  assert.equal(await mod.releaseRecoveredQuota('anthropic', [reading]), true);
  assert.equal(mod.isProviderRateLimited('anthropic'), false);
});

test('a fresh reading never activates a throttle or lifts an outage', async (t) => {
  const mod = await freshModuleWithCleanup(t);
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub() as any);
  await mod.activateOutageWindow('openai-codex', 60_000);

  assert.equal(await mod.releaseRecoveredQuota('openai-codex', [{ type: 'outage', utilization: 0 }]), false);
  assert.equal(await mod.releaseRecoveredQuota('provider-b', [{ type: 'five_hour', utilization: 0.99 }]), false);
  assert.equal(mod.isProviderRateLimited('openai-codex'), true);
  assert.equal(mod.isProviderRateLimited('provider-b'), false);
});


test('hard quota rejection precedes disabled soft policy and a soft clear; a missing reset is bounded by the window', async (t) => {
  const quota = await import('../src/domain/costs/quota-admission.js');
  t.onTestFinished(() => quota.disposeQuotaAdmission());
  const mod = await freshModuleWithCleanup(t);
  await updateSettings({ providerRateLimits: { anthropic: { enabled: false } } });
  let blocks: import('../src/domain/costs/quota-admission.js').HardQuotaBlock[] = [];
  await quota.initQuotaAdmission({ persistence: {
    load: async () => blocks, save: async (next) => { blocks = next; },
  }, loadUsage: async () => [] });
  await mod.initRateLimitThrottle(makeAdapterStub(), makePersistenceStub());
  await mod.handleRateLimitEvent({ status: 'rejected', rateLimitType: 'seven_day' }, {
    provider: 'anthropic', displayName: 'Anthropic', mode: 'work',
  });
  const selection = { backend: 'claude' as const, provider: null, connection: 'work', model: 'sonnet', thinking: null };
  assert.equal(quota.quotaPauseFor(selection, 'maintenance')?.kind, 'hard');
  await mod.clearThrottle('anthropic::work');
  assert.equal(quota.quotaPauseFor(selection, 'human')?.kind, 'hard');
  assert.ok(Math.abs(blocks[0].windows[0].resetsAt! - (Date.now() / 1000 + 7 * 86_400)) < 5);
});


test('persisting a real manual soft clear leaves the hard latch intact after restart', async (t) => {
  const quota = await import('../src/domain/costs/quota-admission.js');
  t.onTestFinished(() => quota.disposeQuotaAdmission());
  const mod = await freshModuleWithCleanup(t);
  let blocks: import('../src/domain/costs/quota-admission.js').HardQuotaBlock[] = [];
  const persistence = { load: async () => blocks, save: async (next: typeof blocks) => { blocks = next; } };
  await quota.initQuotaAdmission({ persistence, loadUsage: async () => [] });
  const soft = makePersistenceStub();
  await mod.initRateLimitThrottle(makeAdapterStub(), soft);
  await mod.handleRateLimitEvent({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.now() / 1000 + 300 }, {
    provider: 'anthropic', displayName: 'Anthropic', mode: 'work',
  });
  assert.equal(mod.isProviderModeRateLimited('anthropic', 'work'), true);
  await mod.clearThrottle('anthropic::work');
  assert.equal(soft.getSaved(), null);
  quota.disposeQuotaAdmission();
  await quota.initQuotaAdmission({ persistence, loadUsage: async () => [] });
  const selection = { backend: 'claude' as const, provider: null, connection: 'work', model: 'sonnet', thinking: null };
  assert.equal(quota.quotaPauseFor(selection, 'human')?.kind, 'hard');
});
