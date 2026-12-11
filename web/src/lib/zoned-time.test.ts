import { describe, expect, it } from 'vitest';
import {
  addDays, allTimeZones, isTimeZone, parseDateKey, weekdayOf, zonedDateKey, zonedParts, zonedToEpoch,
} from './zoned-time';

const iso = (epoch: number) => new Date(epoch).toISOString();

describe('zonedParts', () => {
  it('reads the date and clock a zone shows', () => {
    const t = Date.parse('2026-12-05T06:59:00Z');
    expect(zonedParts(t, 'Etc/GMT+12')).toMatchObject({ year: 2026, month: 12, day: 4, hour: 18, minute: 59, weekday: 5 });
    expect(zonedParts(t, 'Asia/Shanghai')).toMatchObject({ day: 5, hour: 14, minute: 59, weekday: 6 });
    expect(zonedDateKey(t, 'America/Denver')).toBe('2026-12-04');
  });

  it('reports midnight as hour 0', () => {
    expect(zonedParts(Date.parse('2026-01-01T00:00:00Z'), 'UTC').hour).toBe(0);
  });
});

describe('zonedToEpoch', () => {
  it('converts a wall clock to epoch in the given zone', () => {
    expect(iso(zonedToEpoch('2026-12-04', '23:59', 'Etc/GMT+12'))).toBe('2026-12-05T11:59:00.000Z');
    expect(iso(zonedToEpoch('2026-07-01', '10:00', 'America/Denver'))).toBe('2026-07-01T16:00:00.000Z');
    expect(iso(zonedToEpoch('2026-01-01', '10:00', 'America/Denver'))).toBe('2026-01-01T17:00:00.000Z');
  });

  it('moves a time skipped by a DST jump forward', () => {
    expect(iso(zonedToEpoch('2026-03-08', '02:30', 'America/Denver'))).toBe('2026-03-08T09:30:00.000Z');
    expect(iso(zonedToEpoch('2026-03-29', '02:30', 'Europe/Berlin'))).toBe('2026-03-29T01:30:00.000Z');
  });

  it('resolves the repeated hour to its first instance', () => {
    expect(iso(zonedToEpoch('2026-11-01', '01:30', 'America/Denver'))).toBe('2026-11-01T07:30:00.000Z');
    expect(iso(zonedToEpoch('2026-10-25', '02:30', 'Europe/Berlin'))).toBe('2026-10-25T00:30:00.000Z');
  });

  it('rejects malformed input', () => {
    expect(zonedToEpoch('2026-02-30', '10:00', 'UTC')).toBeNaN();
    expect(zonedToEpoch('2026-02-01', '24:00', 'UTC')).toBeNaN();
  });
});

describe('date keys', () => {
  it('shifts across months and years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(weekdayOf('2026-12-14')).toBe(1);
    expect(parseDateKey('2026-13-01')).toBeNull();
  });

  it('knows real zones', () => {
    expect(isTimeZone('America/Denver')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
    expect(allTimeZones()).toContain('UTC');
  });
});
