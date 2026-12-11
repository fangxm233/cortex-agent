import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import {
  badgeCount, clockSpan, datedClock, dayChips, deadlineCountdown, gridRange, groupByDay, listRange, listSections, monthGrid,
  monthTitle, originalZoneLabel, relativeDay, sectionLabel, shiftMonth, upcoming, weekdayHeaders, weekStartFor,
} from './agenda-vm';

const en = pickVocab('en');
const zh = pickVocab('zh');
const DENVER = 'America/Denver';

function occ(over: Partial<AgendaOccurrenceInfo> & { startAt: number }): AgendaOccurrenceInfo {
  return {
    itemId: 'ag_1', occurrence: '2026-12-14', kind: 'event', title: 'Sync', allDay: false, timezone: DENVER,
    start: '2026-12-14T10:00', status: 'open', repeating: false, overdue: false, ...over,
  };
}

const at = (iso: string) => Date.parse(iso);

describe('month grid', () => {
  it('starts weeks on Monday in Chinese and Sunday in English', () => {
    expect(weekStartFor('zh')).toBe(1);
    expect(weekStartFor('en')).toBe(0);
    expect(weekdayHeaders(1, zh)[0]).toBe('周一');
    expect(weekdayHeaders(0, en)[0]).toBe('Sun');
  });

  it('covers the month in whole weeks', () => {
    // December 2026 starts on a Tuesday and ends on a Thursday.
    const sunday = monthGrid({ year: 2026, month: 12 }, 0, '2026-12-11');
    expect(sunday[0].date).toBe('2026-11-29');
    expect(sunday.at(-1)!.date).toBe('2027-01-02');
    expect(sunday).toHaveLength(35);
    expect(sunday.find((d) => d.today)!.date).toBe('2026-12-11');

    const monday = monthGrid({ year: 2026, month: 12 }, 1, '2026-12-11');
    expect(monday[0].date).toBe('2026-11-30');
    expect(monday.at(-1)!.date).toBe('2027-01-03');
    expect(monday.filter((d) => d.inMonth)).toHaveLength(31);
  });

  it('turns months over years and titles them per language', () => {
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
    expect(monthTitle({ year: 2026, month: 12 }, en)).toBe('December 2026');
    expect(monthTitle({ year: 2026, month: 12 }, zh)).toBe('2026年12月');
  });

  it('queries the grid as an epoch range in the display zone', () => {
    const range = gridRange(monthGrid({ year: 2026, month: 12 }, 0, ''), DENVER);
    expect(new Date(range.from).toISOString()).toBe('2026-11-29T07:00:00.000Z');
    expect(new Date(range.to).toISOString()).toBe('2027-01-03T07:00:00.000Z');
  });

  it('starts the list at today in the current month', () => {
    const now = at('2026-12-11T20:00:00Z');
    expect(new Date(listRange({ year: 2026, month: 12 }, DENVER, now).from).toISOString()).toBe('2026-12-11T07:00:00.000Z');
    expect(new Date(listRange({ year: 2027, month: 1 }, DENVER, now).from).toISOString()).toBe('2027-01-01T07:00:00.000Z');
  });
});

describe('grouping', () => {
  it('buckets by display-zone day, all-day first, then by time', () => {
    const late = occ({ itemId: 'a', startAt: at('2026-12-15T05:30:00Z'), title: 'Late' }); // Dec 14 22:30 Denver
    const allDay = occ({ itemId: 'b', allDay: true, start: '2026-12-14', startAt: at('2026-12-14T16:00:00Z') });
    const early = occ({ itemId: 'c', startAt: at('2026-12-14T16:00:00Z'), title: 'Early' });
    const next = occ({ itemId: 'd', startAt: at('2026-12-16T16:00:00Z') });
    const days = groupByDay([next, late, early, allDay], DENVER);
    expect([...days.keys()]).toEqual(['2026-12-14', '2026-12-16']);
    expect(days.get('2026-12-14')!.map((o) => o.itemId)).toEqual(['b', 'c', 'a']);
  });

  it('collapses a crowded day to chips and a +N', () => {
    const list = [1, 2, 3, 4, 5].map((i) => occ({ itemId: `x${i}`, startAt: i }));
    expect(dayChips(list.slice(0, 3))).toEqual({ chips: list.slice(0, 3), more: 0 });
    expect(dayChips(list)).toEqual({ chips: list.slice(0, 2), more: 3 });
  });

  it('lists overdue deadlines once, ahead of the days', () => {
    const now = at('2026-12-11T20:00:00Z');
    const overdue = occ({ itemId: 'due', kind: 'deadline', overdue: true, startAt: at('2026-12-11T16:00:00Z') });
    const today = occ({ itemId: 't', startAt: at('2026-12-11T22:00:00Z') });
    const tomorrow = occ({ itemId: 'm', startAt: at('2026-12-12T18:00:00Z') });
    const later = occ({ itemId: 'l', startAt: at('2026-12-14T18:00:00Z') });
    const sections = listSections({ occurrences: [overdue, today, tomorrow, later], overdue: [overdue] }, DENVER, now);
    expect(sections.map((s) => [s.kind, s.rows.map((o) => o.itemId)])).toEqual([
      ['overdue', ['due']], ['today', ['t']], ['tomorrow', ['m']], ['date', ['l']],
    ]);
    expect(sectionLabel(sections[3], en)).toBe('Mon, Dec 14');
    expect(sectionLabel(sections[3], zh)).toBe('12月14日 周一');
    expect(sectionLabel(sections[2], zh)).toBe('明天 · 12月12日 周六');
  });

  it('counts today and overdue for the badge and picks what is next', () => {
    const now = at('2026-12-11T20:00:00Z');
    const overdue = occ({ itemId: 'due', kind: 'deadline', overdue: true, startAt: at('2026-12-10T16:00:00Z') });
    const past = occ({ itemId: 'p', startAt: at('2026-12-11T15:00:00Z') });
    const done = occ({ itemId: 'd', status: 'done', startAt: at('2026-12-11T22:00:00Z') });
    const soon = occ({ itemId: 's', startAt: at('2026-12-11T23:00:00Z') });
    const later = occ({ itemId: 'l', startAt: at('2026-12-13T23:00:00Z') });
    const result = { occurrences: [past, done, soon, later], overdue: [overdue] };
    expect(badgeCount(result, DENVER, now)).toBe(3);
    expect(upcoming(result, now, 3).map((o) => o.itemId)).toEqual(['due', 's', 'l']);
  });
});

describe('labels', () => {
  it('shows the item zone when it reads differently from the display zone', () => {
    const aoe = occ({ timezone: 'Etc/GMT+12', start: '2026-12-04T23:59', startAt: at('2026-12-05T11:59:00Z') });
    expect(clockSpan(aoe, DENVER, en)).toBe('04:59');
    expect(originalZoneLabel(aoe, DENVER, en)).toBe('12-04 23:59 AoE');
    const sameOffset = occ({ timezone: 'America/Edmonton', startAt: at('2026-12-05T11:59:00Z') });
    expect(originalZoneLabel(sameOffset, DENVER, en)).toBeNull();
    expect(originalZoneLabel({ ...aoe, allDay: true }, DENVER, en)).toBeNull();
  });

  it('spans a timed event and counts a deadline down or up', () => {
    const now = at('2026-12-11T20:00:00Z');
    const meeting = occ({ startAt: at('2026-12-11T21:00:00Z'), endAt: at('2026-12-11T22:30:00Z') });
    expect(clockSpan(meeting, DENVER, en)).toBe('14:00–15:30');
    const due = occ({ kind: 'deadline', startAt: at('2026-12-12T00:00:00Z') });
    expect(deadlineCountdown(due, now, en, 'en')).toBe('in 4h');
    expect(deadlineCountdown({ ...due, startAt: at('2026-12-09T20:00:00Z') }, now, zh, 'zh')).toBe('逾期 2天');
    expect(deadlineCountdown({ ...due, status: 'done' }, now, en, 'en')).toBe('');
  });

  it('dates the clock for rows listed away from their day', () => {
    expect(datedClock(occ({ kind: 'deadline', startAt: at('2026-12-10T00:00:00Z') }), DENVER, en)).toBe('12-09 17:00');
    expect(datedClock(occ({ allDay: true, start: '2026-12-08', startAt: at('2026-12-08T07:00:00Z') }), DENVER, zh)).toBe('12-08 全天');
  });
});

describe('relativeDay', () => {
  it('names today and tomorrow in the display zone and dates the rest', () => {
    const now = at('2026-12-11T20:00:00Z'); // 13:00 Dec 11 in Denver
    expect(relativeDay(occ({ startAt: at('2026-12-12T05:00:00Z') }), DENVER, now, en)).toBe('Today');
    expect(relativeDay(occ({ startAt: at('2026-12-12T08:00:00Z') }), DENVER, now, zh)).toBe('明天');
    expect(relativeDay(occ({ startAt: at('2026-12-14T17:00:00Z') }), DENVER, now, en)).toBe('Mon, Dec 14');
    // An all-day item keeps its own date even where its start instant falls on another day.
    const allDay = occ({ allDay: true, start: '2026-12-12', startAt: at('2026-12-12T00:00:00Z') });
    expect(relativeDay(allDay, DENVER, now, en)).toBe('Tomorrow');
  });
});
