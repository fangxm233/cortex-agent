import { afterEach, expect, test } from 'vitest';
import { _testResetQuotaReadings, noteQuotaReading, noteUsageReadings, quotaEta } from '../src/domain/costs/quota-readings.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const RESET = NOW / 1000 + 4 * 3600;

function rising(points: number, step: number, start = 0.5, resetsAt = RESET) {
  for (let i = 0; i < points; i++) {
    noteQuotaReading({ provider: 'anthropic', route: 'work', type: 'five_hour', utilization: start + i * step, resetsAt, observedAt: NOW - (points - 1 - i) * 10 * MIN });
  }
}

afterEach(() => _testResetQuotaReadings());

test('a steady rise gives the time it reaches the threshold', () => {
  rising(5, 0.02);
  const eta = quotaEta('anthropic', 'work', 'five_hour', undefined, 0.9, NOW);
  expect(eta?.ratePerHour).toBeCloseTo(0.12, 5);
  expect(eta?.at).toBe(Math.round((NOW + (0.9 - 0.58) / 0.12 * 3_600_000) / 1000));
});

test('no estimate without a rising trend or enough span', () => {
  rising(5, 0);
  expect(quotaEta('anthropic', 'work', 'five_hour', undefined, 0.9, NOW)).toBeNull();
  _testResetQuotaReadings();
  noteQuotaReading({ provider: 'anthropic', route: 'work', type: 'five_hour', utilization: 0.5, resetsAt: RESET, observedAt: NOW - 2 * MIN });
  noteQuotaReading({ provider: 'anthropic', route: 'work', type: 'five_hour', utilization: 0.6, resetsAt: RESET, observedAt: NOW });
  expect(quotaEta('anthropic', 'work', 'five_hour', undefined, 0.9, NOW)).toBeNull();
});

test('a threshold the window would only reach after its reset has no time', () => {
  rising(5, 0.002);
  const eta = quotaEta('anthropic', 'work', 'five_hour', undefined, 0.9, NOW);
  expect(eta).not.toBeNull();
  expect(eta?.at).toBeNull();
});

test('a new period starts the history over', () => {
  rising(5, 0.02);
  noteQuotaReading({ provider: 'anthropic', route: 'work', type: 'five_hour', utilization: 0.01, resetsAt: RESET + 5 * 3600, observedAt: NOW + MIN });
  expect(quotaEta('anthropic', 'work', 'five_hour', undefined, 0.9, NOW + MIN)).toBeNull();
});

test('usage rows feed live subscription readings only', () => {
  const row = (freshness: 'live' | 'stale', observedAt: number, utilization: number) => ({
    provider: 'anthropic', route: 'work', billing: 'subscription' as const, displayName: 'Anthropic', modes: ['work'],
    observedAt: observedAt / 1000, freshness, windows: [{ type: 'seven_day', utilization, resetsAt: RESET }],
  });
  noteUsageReadings([row('live', NOW - 30 * MIN, 0.5), row('stale', NOW - 15 * MIN, 0.9), row('live', NOW, 0.6)]);
  expect(quotaEta('anthropic', 'work', 'seven_day', undefined, 0.9, NOW)?.ratePerHour).toBeCloseTo(0.2, 5);
});
