import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startServerUpdateSchedule } from '../src/domain/system/server-update-schedule.js';
import type { SystemUpdateCheckResult } from '../src/domain/system/server-update-coordinator.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const current: SystemUpdateCheckResult = { status: 'current' };
const timeout: SystemUpdateCheckResult = { status: 'error', failure: 'timeout', detail: 'npm ERR! network' };

let stop: (() => void) | null = null;

function start(results: SystemUpdateCheckResult[]) {
  const check = vi.fn(async () => results.shift() ?? current);
  const log = { warn: vi.fn(), error: vi.fn() };
  stop = startServerUpdateSchedule({ check, log }).stop;
  return { check, log };
}

/** The machine sleeps for `ms`: the wall clock moves on while no timer runs. */
function sleepFor(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  stop?.();
  stop = null;
  vi.useRealTimers();
});

it('checks a minute after boot and then once a day', async () => {
  const { check } = start([]);
  await vi.advanceTimersByTimeAsync(MIN - 1);
  expect(check).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(check).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(DAY);
  expect(check).toHaveBeenCalledTimes(2);
});

it('a check that came due during a sleep waits a minute after the wake', async () => {
  const { check } = start([]);
  await vi.advanceTimersByTimeAsync(MIN);
  expect(check).toHaveBeenCalledTimes(1);

  sleepFor(DAY + 3 * 60 * MIN);
  await vi.advanceTimersByTimeAsync(DAY);
  expect(check).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(MIN);
  expect(check).toHaveBeenCalledTimes(2);
});

it('a failed check is retried twice, ten minutes apart, and only the last failure is an error', async () => {
  const { check, log } = start([timeout, timeout, timeout]);
  await vi.advanceTimersByTimeAsync(MIN);
  expect(log.error).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/check failed: timeout; retrying in 10 min/));

  await vi.advanceTimersByTimeAsync(10 * MIN);
  expect(check).toHaveBeenCalledTimes(2);
  expect(log.error).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(10 * MIN);
  expect(check).toHaveBeenCalledTimes(3);
  expect(log.error).toHaveBeenCalledTimes(1);
  expect(log.error).toHaveBeenCalledWith('Server auto-update check failed: timeout');
  expect(log.warn).toHaveBeenCalledWith('Server auto-update check detail: npm ERR! network');

  await vi.advanceTimersByTimeAsync(DAY);
  expect(check).toHaveBeenCalledTimes(4);
});

it('a retry that succeeds logs no error', async () => {
  const { check, log } = start([timeout]);
  await vi.advanceTimersByTimeAsync(11 * MIN);
  expect(check).toHaveBeenCalledTimes(2);
  expect(log.error).not.toHaveBeenCalled();
});

it('stop cancels the pending check', async () => {
  const { check } = start([]);
  stop!();
  await vi.advanceTimersByTimeAsync(2 * DAY);
  expect(check).not.toHaveBeenCalled();
});
