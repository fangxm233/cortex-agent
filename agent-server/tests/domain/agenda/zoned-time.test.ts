import { describe, expect, test } from 'vitest';
import {
  addDays, dayNumber, epochToWall, formatWall, isValidTimeZone, parseWall, weekdayOf, zonedToEpoch,
} from '../../../src/domain/agenda/zoned-time.js';

const DENVER = 'America/Denver';
const iso = (ms: number) => new Date(ms).toISOString();

describe('parseWall / formatWall', () => {
  test('accepts date-times and dates, rejects impossible values', () => {
    expect(parseWall('2026-12-20T14:05')).toEqual({ y: 2026, m: 12, d: 20, hh: 14, mm: 5, dateOnly: false });
    expect(parseWall('2026-02-28')).toEqual({ y: 2026, m: 2, d: 28, hh: 0, mm: 0, dateOnly: true });
    expect(parseWall('2026-02-29')).toBeNull();
    expect(parseWall('2026-13-01')).toBeNull();
    expect(parseWall('2026-12-20T24:00')).toBeNull();
    expect(parseWall('20261220')).toBeNull();
  });

  test('round-trips through formatWall', () => {
    expect(formatWall(parseWall('2026-03-08T02:30')!)).toBe('2026-03-08T02:30');
    expect(formatWall(parseWall('2026-03-08')!)).toBe('2026-03-08');
  });
});

describe('zonedToEpoch', () => {
  test('ordinary winter and summer times in Denver', () => {
    expect(iso(zonedToEpoch(parseWall('2026-12-20T14:00')!, DENVER))).toBe('2026-12-20T21:00:00.000Z');
    expect(iso(zonedToEpoch(parseWall('2026-07-01T09:30')!, DENVER))).toBe('2026-07-01T15:30:00.000Z');
  });

  test('a wall time in the spring-forward gap shifts forward by the gap', () => {
    // 2026-03-08 02:30 does not exist in Denver; it reads as 03:30 MDT.
    const t = zonedToEpoch(parseWall('2026-03-08T02:30')!, DENVER);
    expect(iso(t)).toBe('2026-03-08T09:30:00.000Z');
    expect(formatWall(epochToWall(t, DENVER))).toBe('2026-03-08T03:30');
  });

  test('an ambiguous fall-back wall time picks the earlier instant', () => {
    // 2026-11-01 01:30 happens twice in Denver: MDT (07:30Z) then MST (08:30Z).
    expect(iso(zonedToEpoch(parseWall('2026-11-01T01:30')!, DENVER))).toBe('2026-11-01T07:30:00.000Z');
  });

  test('AoE is UTC-12 all year', () => {
    expect(iso(zonedToEpoch(parseWall('2026-12-04T23:59')!, 'Etc/GMT+12'))).toBe('2026-12-05T11:59:00.000Z');
  });

  test('half-hour and southern-hemisphere zones', () => {
    expect(iso(zonedToEpoch(parseWall('2026-06-01T12:00')!, 'Asia/Kolkata'))).toBe('2026-06-01T06:30:00.000Z');
    expect(iso(zonedToEpoch(parseWall('2026-01-15T12:00')!, 'Australia/Sydney'))).toBe('2026-01-15T01:00:00.000Z');
  });
});

describe('epochToWall', () => {
  test('carries the weekday of the local date', () => {
    const w = epochToWall(Date.parse('2026-12-21T03:00:00Z'), DENVER);
    expect(formatWall(w)).toBe('2026-12-20T20:00');
    expect(w.weekday).toBe(0);
  });
});

describe('civil date helpers', () => {
  test('addDays crosses months and leap days', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  test('weekdayOf and dayNumber', () => {
    expect(weekdayOf('2026-12-14')).toBe(1);
    expect(dayNumber('2026-12-15') - dayNumber('2026-12-14')).toBe(1);
  });

  test('isValidTimeZone', () => {
    expect(isValidTimeZone(DENVER)).toBe(true);
    expect(isValidTimeZone('Etc/GMT+12')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});
