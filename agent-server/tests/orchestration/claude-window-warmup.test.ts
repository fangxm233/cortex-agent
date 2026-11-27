import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuotaPause } from '../../src/domain/costs/quota-admission.js';
const quota = vi.hoisted(() => ({ pause: vi.fn((): QuotaPause | null => null) }));
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: quota.pause, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
afterEach(() => quota.pause.mockReset());
import { writeConnections } from '../../src/core/connections-file.js';
import { CLAUDE_ACCOUNTS_HOME } from '../../src/core/paths.js';
import {
  WARMUP_QUIET_MS, WARMUP_RETRY_MS, fiveHourEnd, newWarmupState, tickAllWindowWarmups, tickWindowWarmup,
  warmupLaunch, type WarmupDeps, type WarmupState, type WindowEnd,
} from '../../src/orchestration/claude-window-warmup.js';

const MIN = 60_000;
const START = 1_000_000_000_000;

interface Harness {
  deps: WarmupDeps;
  clock: { now: number };
  end: { value: WindowEnd };
  running: { value: boolean };
  warm: ReturnType<typeof vi.fn>;
  collect: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<WarmupDeps> = {}): Harness {
  const clock = { now: START };
  const end: { value: WindowEnd } = { value: START };
  const running = { value: false };
  const warm = vi.fn(async (_connection: string) => {});
  const collect = vi.fn(async () => []);
  const deps: WarmupDeps = {
    enabled: () => true,
    connection: () => 'subscription',
    windowEnd: async () => end.value,
    claudeRunning: () => running.value,
    warm,
    collectUsage: collect,
    now: () => clock.now,
    ...overrides,
  };
  return { deps, clock, end, running, warm, collect };
}

/** Tick once a minute from the current clock until `untilMs` past START. */
async function tickUntil(h: Harness, state: ReturnType<typeof newWarmupState>, untilMs: number): Promise<number> {
  let warmed = 0;
  while (h.clock.now < START + untilMs) {
    if (await tickWindowWarmup(state, h.deps)) warmed++;
    h.clock.now += MIN;
  }
  return warmed;
}

describe('fiveHourEnd', () => {
  it('reads the five-hour reset in epoch ms, null for an idle window, undefined without one', () => {
    const row = (windows: Array<{ type: string; resetsAt: number | null }>) => ({
      provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], observedAt: 1, freshness: 'live' as const,
      windows: windows.map((window) => ({ ...window, utilization: 0 })),
    });
    expect(fiveHourEnd(row([{ type: 'seven_day', resetsAt: 9 }, { type: 'five_hour', resetsAt: 5 }]))).toBe(5000);
    expect(fiveHourEnd(row([{ type: 'five_hour', resetsAt: null }]))).toBeNull();
    expect(fiveHourEnd(row([{ type: 'seven_day', resetsAt: 9 }]))).toBeUndefined();
    expect(fiveHourEnd(null)).toBeUndefined();
  });
});

describe('tickWindowWarmup', () => {
  it('warms up once the window has been closed and Claude quiet for ten minutes', async () => {
    const h = harness();
    const state = newWarmupState();
    expect(await tickUntil(h, state, WARMUP_QUIET_MS)).toBe(0);
    expect(await tickWindowWarmup(state, h.deps)).toBe(true);
    expect(h.warm).toHaveBeenCalledWith('subscription');
    expect(h.collect).toHaveBeenCalledTimes(1);
  });

  it('hard quota prevents a due warmup without spending its retry interval', async () => {
    const h = harness();
    const state = newWarmupState();
    await tickUntil(h, state, WARMUP_QUIET_MS);
    quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
    expect(await tickWindowWarmup(state, h.deps)).toBe(false);
    expect(h.warm).not.toHaveBeenCalled();
    expect(state.lastAttempt).toBeNull();
    quota.pause.mockReturnValue(null);
    expect(await tickWindowWarmup(state, h.deps)).toBe(true);
    expect(quota.pause).toHaveBeenLastCalledWith(expect.objectContaining({ connection: 'subscription' }), 'maintenance');
  });

  it('rechecks hard quota after awaiting window state, before execution', async () => {
    const h = harness();
    const state = newWarmupState();
    await tickUntil(h, state, WARMUP_QUIET_MS);
    h.deps.windowEnd = async () => {
      quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
      return START;
    };
    expect(await tickWindowWarmup(state, h.deps)).toBe(false);
    expect(h.warm).not.toHaveBeenCalled();
  });

  it('does not warm up while the window is still open', async () => {
    const h = harness();
    h.end.value = START + 60 * MIN;
    expect(await tickUntil(h, newWarmupState(), 50 * MIN)).toBe(0);
    expect(h.warm).not.toHaveBeenCalled();
  });

  it('skips the window when a Claude run started after it closed', async () => {
    const h = harness();
    const state = newWarmupState();
    await tickUntil(h, state, 3 * MIN);
    h.running.value = true;
    await tickUntil(h, state, 4 * MIN);
    h.running.value = false;
    expect(await tickUntil(h, state, 60 * MIN)).toBe(0);
  });

  it('ignores a Claude run that ended before the window closed', async () => {
    const h = harness();
    h.end.value = START + 5 * MIN;
    const state = newWarmupState();
    h.running.value = true;
    await tickUntil(h, state, 2 * MIN);
    h.running.value = false;
    expect(await tickUntil(h, state, 16 * MIN)).toBe(1);
  });

  it('after a restart waits ten minutes of its own watching, even for a long-closed window', async () => {
    const h = harness();
    h.end.value = START - 3 * 60 * MIN;
    const state = newWarmupState();
    expect(await tickUntil(h, state, WARMUP_QUIET_MS)).toBe(0);
    expect(await tickWindowWarmup(state, h.deps)).toBe(true);
  });

  it('counts an idle window without a reset time from when it was first seen idle', async () => {
    const h = harness();
    h.end.value = null;
    const state = newWarmupState();
    expect(await tickUntil(h, state, WARMUP_QUIET_MS)).toBe(0);
    expect(await tickWindowWarmup(state, h.deps)).toBe(true);
  });

  it('warms up once per closed window', async () => {
    const h = harness();
    const state = newWarmupState();
    expect(await tickUntil(h, state, 60 * MIN)).toBe(1);
    h.end.value = h.clock.now + 5 * 60 * MIN;
    await tickWindowWarmup(state, h.deps);
    h.clock.now += 5 * 60 * MIN + MIN;
    expect(await tickUntil(h, state, 6 * 60 * MIN + 20 * MIN)).toBe(1);
  });

  it('retries a failed warm-up no sooner than the retry interval', async () => {
    const h = harness();
    h.warm.mockRejectedValue(new Error('rate limited'));
    const state = newWarmupState();
    await tickUntil(h, state, WARMUP_QUIET_MS + MIN);
    expect(h.warm).toHaveBeenCalledTimes(1);
    await tickUntil(h, state, WARMUP_QUIET_MS + WARMUP_RETRY_MS);
    expect(h.warm).toHaveBeenCalledTimes(1);
    await tickUntil(h, state, WARMUP_QUIET_MS + WARMUP_RETRY_MS + MIN);
    expect(h.warm).toHaveBeenCalledTimes(2);
    expect(h.collect).not.toHaveBeenCalled();
  });

  it('does nothing while disabled and watches afresh once enabled', async () => {
    let enabled = false;
    const h = harness({ enabled: () => enabled });
    const state = newWarmupState();
    expect(await tickUntil(h, state, 30 * MIN)).toBe(0);
    enabled = true;
    expect(await tickUntil(h, state, 30 * MIN + WARMUP_QUIET_MS)).toBe(0);
    expect(await tickWindowWarmup(state, h.deps)).toBe(true);
  });

  it('does nothing without a Claude subscription connection or a five-hour reading', async () => {
    const noConnection = harness({ connection: () => null });
    expect(await tickUntil(noConnection, newWarmupState(), 60 * MIN)).toBe(0);
    const noWindow = harness();
    noWindow.end.value = undefined;
    expect(await tickUntil(noWindow, newWarmupState(), 60 * MIN)).toBe(0);
  });
});

describe('tickAllWindowWarmups', () => {
  it('watches each login on its own: a run as one does not hold back the other', async () => {
    const clock = { now: START };
    const now = () => clock.now;
    const subscription = harness({ now, windowEnd: async () => START + 300 * MIN, claudeRunning: () => true });
    const school = harness({ now, connection: () => 'school' });
    const depsFor = (connection: string) => (connection === 'school' ? school.deps : subscription.deps);
    const states = new Map<string, WarmupState>();
    while (clock.now <= START + WARMUP_QUIET_MS) {
      await tickAllWindowWarmups(states, ['subscription', 'school'], depsFor);
      clock.now += MIN;
    }
    expect(school.warm).toHaveBeenCalledWith('school');
    expect(subscription.warm).not.toHaveBeenCalled();
  });

  it('drops the state of a login that is no longer listed', async () => {
    const h = harness();
    const states = new Map([['gone', newWarmupState()]]);
    await tickAllWindowWarmups(states, ['subscription'], () => h.deps);
    expect([...states.keys()]).toEqual(['subscription']);
  });
});

describe('warmupLaunch', () => {
  it('guards the direct production launch as well as the periodic tick', () => {
    quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
    expect(() => warmupLaunch('subscription')).toThrow(/quota/i);
  });
  it('runs an account warm-up in the account config dir', () => {
    writeConnections([{ id: 'school', backend: 'claude', type: 'account', label: 'School' }]);
    expect(warmupLaunch('school').env.CLAUDE_CONFIG_DIR).toBe(path.join(CLAUDE_ACCOUNTS_HOME, 'school'));
  });
});
