import { describe, expect, test } from 'vitest';
import type { AgendaTimedItem } from '../../../src/core/types/agenda.js';
import { expand, isSeriesDate, seriesDates } from '../../../src/domain/agenda/recurrence.js';

const DENVER = 'America/Denver';
const iso = (ms: number) => new Date(ms).toISOString();

function item(over: Partial<AgendaTimedItem>): AgendaTimedItem {
  return {
    id: 'ag_test0001', kind: 'event', title: 'Sync', allDay: false, start: '2026-12-14T10:00',
    timezone: DENVER, startAt: 0, reminders: [], status: 'open', createdBy: { type: 'user' },
    reminderState: {}, createdAt: 0, updatedAt: 0, ...over,
  };
}

function take(it: Iterable<string>, n: number): string[] {
  const out: string[] = [];
  for (const d of it) {
    out.push(d);
    if (out.length >= n) break;
  }
  return out;
}

describe('seriesDates', () => {
  test('a single item yields its own date', () => {
    expect([...seriesDates(item({}))]).toEqual(['2026-12-14']);
  });

  test('daily with interval and count', () => {
    const it = item({ repeat: { freq: 'daily', interval: 2, count: 3 } });
    expect([...seriesDates(it)]).toEqual(['2026-12-14', '2026-12-16', '2026-12-18']);
  });

  test('weekly on chosen weekdays, every other week, starting mid-week', () => {
    // 2026-12-16 is a Wednesday; Mon+Wed every 2 weeks → Wed 16, Mon 28, Wed 30, Mon Jan 11.
    const it = item({ start: '2026-12-16T09:00', repeat: { freq: 'weekly', interval: 2, weekdays: [3, 1] } });
    expect(take(seriesDates(it), 4)).toEqual(['2026-12-16', '2026-12-28', '2026-12-30', '2027-01-11']);
  });

  test('weekly defaults to the weekday of start', () => {
    const it = item({ repeat: { freq: 'weekly', interval: 1 } });
    expect(take(seriesDates(it), 3)).toEqual(['2026-12-14', '2026-12-21', '2026-12-28']);
  });

  test('monthly on the 31st skips months without one', () => {
    const it = item({ start: '2026-01-31T09:00', repeat: { freq: 'monthly', interval: 1, count: 5 } });
    expect([...seriesDates(it)]).toEqual(['2026-01-31', '2026-03-31', '2026-05-31', '2026-07-31', '2026-08-31']);
  });

  test('yearly on Feb 29 only lands in leap years', () => {
    const it = item({ start: '2028-02-29', allDay: true, repeat: { freq: 'yearly', interval: 1 } });
    expect(take(seriesDates(it), 3)).toEqual(['2028-02-29', '2032-02-29', '2036-02-29']);
  });

  test('until is inclusive', () => {
    const it = item({ repeat: { freq: 'daily', interval: 1, until: '2026-12-16' } });
    expect([...seriesDates(it)]).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);
  });

  test('isSeriesDate', () => {
    const it = item({ repeat: { freq: 'weekly', interval: 1 } });
    expect(isSeriesDate(it, '2026-12-21')).toBe(true);
    expect(isSeriesDate(it, '2026-12-22')).toBe(false);
    expect(isSeriesDate(it, '2026-12-07')).toBe(false);
  });
});

describe('expand', () => {
  test('a weekly 10:00 stays at 10:00 across the DST change', () => {
    const it = item({ start: '2026-03-02T10:00', repeat: { freq: 'weekly', interval: 1, count: 2 } });
    const occ = expand(it, Date.parse('2026-03-01T00:00:00Z'), Date.parse('2026-03-20T00:00:00Z'));
    expect(occ.map(o => iso(o.startAt))).toEqual(['2026-03-02T17:00:00.000Z', '2026-03-09T16:00:00.000Z']);
    expect(occ.map(o => o.start)).toEqual(['2026-03-02T10:00', '2026-03-09T10:00']);
  });

  test('keeps the event length on every occurrence', () => {
    const it = item({ end: '2026-12-14T11:30', repeat: { freq: 'daily', interval: 1, count: 2 } });
    const occ = expand(it, 0, Date.parse('2027-01-01T00:00:00Z'));
    expect(occ.map(o => o.end)).toEqual(['2026-12-14T11:30', '2026-12-15T11:30']);
    expect(occ[1].endAt! - occ[1].startAt).toBe(90 * 60_000);
  });

  test('exdates drop an occurrence but still count toward count', () => {
    const it = item({ repeat: { freq: 'daily', interval: 1, count: 3 }, exdates: ['2026-12-15'] });
    expect(expand(it, 0, Date.parse('2027-01-01T00:00:00Z')).map(o => o.date)).toEqual(['2026-12-14', '2026-12-16']);
  });

  test('an override changes one occurrence and keeps its original date as the key', () => {
    const it = item({
      repeat: { freq: 'daily', interval: 1, count: 3 },
      overrides: { '2026-12-15': { start: '2026-12-15T15:00', title: 'Moved sync' } },
    });
    const occ = expand(it, 0, Date.parse('2027-01-01T00:00:00Z'));
    expect(occ[1]).toMatchObject({ date: '2026-12-15', start: '2026-12-15T15:00', title: 'Moved sync', overridden: true });
  });

  test('an occurrence moved into the window from far outside is found', () => {
    const it = item({
      repeat: { freq: 'monthly', interval: 1 },
      overrides: { '2027-06-14': { start: '2026-12-20T10:00' } },
    });
    const occ = expand(it, Date.parse('2026-12-19T00:00:00Z'), Date.parse('2026-12-21T00:00:00Z'));
    expect(occ.map(o => o.date)).toEqual(['2027-06-14']);
  });

  test('window selects by overlap, so a multi-day all-day event started earlier is included', () => {
    const it = item({ allDay: true, start: '2026-12-10', end: '2026-12-16' });
    const occ = expand(it, Date.parse('2026-12-15T12:00:00Z'), Date.parse('2026-12-16T12:00:00Z'));
    expect(occ).toHaveLength(1);
    expect(occ[0].anchorAt).toBe(Date.parse('2026-12-10T16:00:00Z'));
  });

  test('all-day anchor is 09:00 local; timed anchor is the start', () => {
    const allDay = expand(item({ allDay: true, start: '2026-12-14' }), 0, Date.parse('2027-01-01T00:00:00Z'))[0];
    expect(iso(allDay.startAt)).toBe('2026-12-14T07:00:00.000Z');
    expect(iso(allDay.endAt!)).toBe('2026-12-15T07:00:00.000Z');
    expect(iso(allDay.anchorAt)).toBe('2026-12-14T16:00:00.000Z');
    const timed = expand(item({}), 0, Date.parse('2027-01-01T00:00:00Z'))[0];
    expect(timed.anchorAt).toBe(timed.startAt);
  });

  test('occurrence status: repeating from overrides, single from the item', () => {
    const rep = item({ kind: 'deadline', repeat: { freq: 'daily', interval: 1, count: 2 }, overrides: { '2026-12-14': { status: 'done' } } });
    expect(expand(rep, 0, Date.parse('2027-01-01T00:00:00Z')).map(o => o.status)).toEqual(['done', 'open']);
    expect(expand(item({ kind: 'deadline', status: 'done' }), 0, Date.parse('2027-01-01T00:00:00Z'))[0].status).toBe('done');
  });

  test('caps the number of occurrences', () => {
    const it = item({ repeat: { freq: 'daily', interval: 1 } });
    expect(expand(it, 0, Date.parse('2030-01-01T00:00:00Z'), 50)).toHaveLength(50);
  });
});
