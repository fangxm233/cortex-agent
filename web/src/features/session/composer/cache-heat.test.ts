import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import { clockOrDate } from '@/i18n/time-format';
import { cacheHeatLabel, cacheHeatState, cacheRequestLabel } from './cache-heat';

const MIN = 60_000;
const NOW = Date.parse('2026-11-29T15:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const heat = (expiresIn: number, kept: { until: number; next: number | null } | null = null) => ({
  touchedAt: iso(NOW + expiresIn - 60 * MIN), expiresAt: iso(NOW + expiresIn),
  keepWarmUntil: kept ? iso(NOW + kept.until) : null,
  nextRefreshAt: kept?.next == null ? null : iso(NOW + kept.next),
  lastRequest: null,
});

describe('cacheHeatState', () => {
  it('counts down to expiry, cooling in the last ten minutes', () => {
    expect(cacheHeatState(heat(37 * MIN), NOW, false)).toMatchObject({ level: 'warm', inUse: false, minutesLeft: 37, keptUntil: null });
    expect(cacheHeatState(heat(10 * MIN), NOW, false)?.level).toBe('cooling');
    expect(cacheHeatState(heat(0), NOW, false)?.level).toBe('cold');
  });

  it('stays warm while the next keep-warm read lands before expiry', () => {
    expect(cacheHeatState(heat(5 * MIN, { until: 3 * 60 * MIN, next: 2 * MIN }), NOW, false))
      .toMatchObject({ level: 'warm', minutesLeft: null, keptUntil: NOW + 3 * 60 * MIN });
    expect(cacheHeatState(heat(5 * MIN, { until: 3 * 60 * MIN, next: 7 * MIN }), NOW, false)?.level).toBe('cooling');
    expect(cacheHeatState(heat(5 * MIN, { until: -MIN, next: null }), NOW, false)?.level).toBe('cooling');
  });

  it('trusts the horizon alone from a server that sends no next read', () => {
    const old = { ...heat(5 * MIN), keepWarmUntil: iso(NOW + 60 * MIN) } as Record<string, unknown>;
    delete old.nextRefreshAt;
    expect(cacheHeatState(old as never, NOW, false)?.keptUntil).toBe(NOW + 60 * MIN);
  });

  it('is cold while live when a message sent now would not read it', () => {
    expect(cacheHeatState({ ...heat(37 * MIN, { until: 3 * 60 * MIN, next: 30 * MIN }), miss: 'account' }, NOW, false))
      .toMatchObject({ level: 'cold', miss: 'account', minutesLeft: null, keptUntil: null });
    expect(cacheHeatState({ ...heat(37 * MIN), miss: null }, NOW, false)?.level).toBe('warm');
    // A running turn has already chosen its account and prefix.
    expect(cacheHeatState({ ...heat(37 * MIN), miss: 'prefix' }, NOW, true)).toMatchObject({ level: 'warm', inUse: true });
  });

  it('a running turn is using it; no clock means no indicator', () => {
    expect(cacheHeatState(heat(-MIN), NOW, true)).toMatchObject({ level: 'warm', inUse: true });
    expect(cacheHeatState(null, NOW, false)).toBeNull();
  });
});

describe('labels', () => {
  const L = pickVocab('en');
  it('reads the state', () => {
    expect(cacheHeatLabel(cacheHeatState(heat(37 * MIN), NOW, false)!, L, 'en', NOW)).toBe('Warm · 37 min left');
    expect(cacheHeatLabel(cacheHeatState(heat(4 * MIN), NOW, false)!, L, 'en', NOW)).toBe('Cooling · 4 min left');
    expect(cacheHeatLabel(cacheHeatState(heat(-MIN), NOW, false)!, L, 'en', NOW)).toBe('Cold');
    expect(cacheHeatLabel(cacheHeatState({ ...heat(37 * MIN), miss: 'account' }, NOW, false)!, L, 'en', NOW))
      .toBe('Cold · the next message runs on another account');
    expect(cacheHeatLabel(cacheHeatState({ ...heat(37 * MIN), miss: 'quota' }, NOW, false)!, pickVocab('zh'), 'zh', NOW))
      .toBe('已冷 · 额度等待超过缓存有效期');
    const kept = NOW + 3 * 60 * MIN;
    expect(cacheHeatLabel(cacheHeatState(heat(5 * MIN, { until: 3 * 60 * MIN, next: MIN }), NOW, false)!, L, 'en', NOW))
      .toBe(`Warm · kept to ~${clockOrDate(kept, NOW, 'en')}`);
  });

  it('reads the latest request as hit rate, tokens, source and age', () => {
    const request = { at: iso(NOW - 3 * MIN), source: 'refresh' as const, readTokens: 234_000, writeTokens: 1_200, inputTokens: 0 };
    expect(cacheRequestLabel(request, L, 'en', NOW)).toBe('Hit 99% · read 234k / write 1.2k · keep-warm · 3m ago');
    expect(cacheRequestLabel({ ...request, source: 'turn', readTokens: 18_000, writeTokens: 220_000, inputTokens: 3 }, L, 'en', NOW))
      .toBe('Hit 7% · read 18k / write 220k · turn · 3m ago');
    expect(cacheRequestLabel(null, L, 'en', NOW)).toBeNull();
  });
});
