import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import { clockOrDate } from '@/i18n/time-format';
import { cacheHeatLabel, cacheHeatState } from './cache-heat';

const MIN = 60_000;
const NOW = Date.parse('2026-11-29T15:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const heat = (expiresIn: number, keptFor: number | null = null) => ({
  touchedAt: iso(NOW + expiresIn - 60 * MIN), expiresAt: iso(NOW + expiresIn),
  keepWarmUntil: keptFor === null ? null : iso(NOW + keptFor),
});

describe('cacheHeatState', () => {
  it('counts down to expiry, cooling in the last ten minutes', () => {
    expect(cacheHeatState(heat(37 * MIN), NOW, false)).toEqual({ level: 'warm', inUse: false, minutesLeft: 37, keptUntil: null });
    expect(cacheHeatState(heat(10 * MIN), NOW, false)?.level).toBe('cooling');
    expect(cacheHeatState(heat(0), NOW, false)?.level).toBe('cold');
  });

  it('stays warm while keep-warm is ahead, and counts down once it is past', () => {
    expect(cacheHeatState(heat(5 * MIN, 3 * 60 * MIN), NOW, false)).toEqual({ level: 'warm', inUse: false, minutesLeft: null, keptUntil: NOW + 3 * 60 * MIN });
    expect(cacheHeatState(heat(5 * MIN, -MIN), NOW, false)?.level).toBe('cooling');
  });

  it('a running turn is using it; no clock means no indicator', () => {
    expect(cacheHeatState(heat(-MIN), NOW, true)).toMatchObject({ level: 'warm', inUse: true });
    expect(cacheHeatState(null, NOW, false)).toBeNull();
  });
});

describe('cacheHeatLabel', () => {
  const L = pickVocab('en');
  it('reads the state', () => {
    expect(cacheHeatLabel(cacheHeatState(heat(37 * MIN), NOW, false)!, L, 'en', NOW)).toBe('Warm · 37 min left');
    expect(cacheHeatLabel(cacheHeatState(heat(4 * MIN), NOW, false)!, L, 'en', NOW)).toBe('Cooling · 4 min left');
    expect(cacheHeatLabel(cacheHeatState(heat(-MIN), NOW, false)!, L, 'en', NOW)).toBe('Cold');
    const kept = NOW + 3 * 60 * MIN;
    expect(cacheHeatLabel(cacheHeatState(heat(5 * MIN, 3 * 60 * MIN), NOW, false)!, L, 'en', NOW))
      .toBe(`Warm · kept until ${clockOrDate(kept, NOW, 'en')}`);
  });
});
