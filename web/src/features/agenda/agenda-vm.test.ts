import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import {
  badgeCount, clockSpan, continuesOn, datedClock, dayHeading, dayRelative, doneToggleInput, growSpan, initialSpan, jumpMonth, listJumpFor,
  mergeChunks, monthAtScroll, monthRange, gridRange, groupByDay, listSections, monthGrid, monthTitle,
  occurrenceDays, originalZoneLabel, overdueBar, relativeDay, sectionLabel, shiftMonth, spanMonths, spanWith, timelineMonths,
  upcoming, upcomingWhen, weekdayHeaders, weekStartFor,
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

  it('lists overdue deadlines once, ahead of the days', () => {
    const now = at('2026-12-11T20:00:00Z');
    const overdue = occ({ itemId: 'due', kind: 'task', overdue: true, startAt: at('2026-12-11T16:00:00Z') });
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
    const overdue = occ({ itemId: 'due', kind: 'task', overdue: true, startAt: at('2026-12-10T16:00:00Z') });
    const past = occ({ itemId: 'p', startAt: at('2026-12-11T15:00:00Z') });
    const done = occ({ itemId: 'd', status: 'done', startAt: at('2026-12-11T22:00:00Z') });
    const soon = occ({ itemId: 's', startAt: at('2026-12-11T23:00:00Z') });
    const later = occ({ itemId: 'l', startAt: at('2026-12-13T23:00:00Z') });
    const result = { occurrences: [past, done, soon, later], overdue: [overdue] };
    expect(badgeCount(result, DENVER, now)).toBe(2);
    expect(upcoming(result, now, 3).map((o) => o.itemId)).toEqual(['due', 's', 'l']);
  });
});

describe('labels', () => {
  it('shows the item zone when it reads differently from the display zone', () => {
    const aoe = occ({ timezone: 'Etc/GMT+12', start: '2026-12-04T23:59', startAt: at('2026-12-05T11:59:00Z') });
    expect(clockSpan(aoe, DENVER, en)).toBe('04:59');
    expect(originalZoneLabel(aoe, DENVER, en)).toBe('AoE Dec 4 23:59');
    expect(originalZoneLabel(aoe, DENVER, zh)).toBe('AoE 4日 23:59');
    const sameOffset = occ({ timezone: 'America/Edmonton', startAt: at('2026-12-05T11:59:00Z') });
    expect(originalZoneLabel(sameOffset, DENVER, en)).toBeNull();
    expect(originalZoneLabel({ ...aoe, allDay: true }, DENVER, en)).toBeNull();
  });

  it('spans a timed event with an end; a point in time or a task shows its clock', () => {
    const meeting = occ({ startAt: at('2026-12-11T21:00:00Z'), endAt: at('2026-12-11T22:30:00Z') });
    expect(clockSpan(meeting, DENVER, en)).toBe('14:00–15:30');
    expect(clockSpan({ ...meeting, endAt: undefined }, DENVER, en)).toBe('14:00');
    expect(clockSpan({ ...meeting, kind: 'task' }, DENVER, en)).toBe('14:00');
  });

  it('heads a list day with how far it is', () => {
    expect(dayHeading('2026-12-11', '2026-12-11', zh)).toEqual({ label: '今天 · 12月11日 周五', relative: '' });
    expect(dayHeading('2026-12-14', '2026-12-11', zh)).toEqual({ label: '12月14日 周一', relative: '3 天后' });
    expect(dayHeading('2026-12-12', '2026-12-11', en)).toEqual({ label: 'Sat, Dec 12', relative: 'Tomorrow' });
    expect(dayRelative('2026-12-10', '2026-12-11', zh)).toBe('昨天');
    expect(dayRelative('2026-11-30', '2026-12-11', en)).toBe('11 days ago');
    expect(dayRelative('2027-01-31', '2026-12-11', en)).toBe('in 51 days');
  });

  it('dates the clock for rows listed away from their day', () => {
    expect(datedClock(occ({ kind: 'task', startAt: at('2026-12-10T00:00:00Z') }), DENVER, en)).toBe('12-09 17:00');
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

describe('multi-day items', () => {
  // Conference travel, Dec 28-30, as an all-day item and as a timed one (Mon 09:00 to Wed 17:00 Denver).
  const trip = occ({ itemId: 'trip', allDay: true, start: '2026-12-28', end: '2026-12-30', startAt: at('2026-12-28T07:00:00Z'), endAt: at('2026-12-31T07:00:00Z') });
  const timed = occ({ itemId: 'timed', start: '2026-12-28T09:00', end: '2026-12-30T17:00', startAt: at('2026-12-28T16:00:00Z'), endAt: at('2026-12-31T00:00:00Z') });

  it('covers every day from start to end in the display zone', () => {
    expect(occurrenceDays(trip, DENVER)).toEqual(['2026-12-28', '2026-12-29', '2026-12-30']);
    expect(occurrenceDays(timed, DENVER)).toEqual(['2026-12-28', '2026-12-29', '2026-12-30']);
    // The same instants seen from Shanghai run Dec 29 01:00 to Dec 31 08:00.
    expect(occurrenceDays(timed, 'Asia/Shanghai')).toEqual(['2026-12-29', '2026-12-30', '2026-12-31']);
    const toMidnight = occ({ startAt: at('2026-12-29T05:00:00Z'), endAt: at('2026-12-29T07:00:00Z') }); // 22:00 to 00:00
    expect(occurrenceDays(toMidnight, DENVER)).toEqual(['2026-12-28']);
    expect(occurrenceDays(occ({ kind: 'task', startAt: at('2026-12-28T16:00:00Z') }), DENVER)).toEqual(['2026-12-28']);
    expect(occurrenceDays(trip, DENVER, { first: '2026-12-29', last: '2027-01-31' })).toEqual(['2026-12-29', '2026-12-30']);
  });

  it('marks the days after the first as continuations', () => {
    expect(continuesOn(timed, '2026-12-28', DENVER)).toBe(false);
    expect(continuesOn(timed, '2026-12-29', DENVER)).toBe(true);
    expect(continuesOn(trip, '2026-12-30', DENVER)).toBe(true);
  });

  it('puts the item on each day it covers, with continuations among the all-day items', () => {
    const breakfast = occ({ itemId: 'b', startAt: at('2026-12-29T15:00:00Z') }); // Dec 29 08:00
    const days = groupByDay([breakfast, timed], DENVER);
    expect([...days.keys()]).toEqual(['2026-12-28', '2026-12-29', '2026-12-30']);
    expect(days.get('2026-12-29')!.map((o) => o.itemId)).toEqual(['timed', 'b']);
    const clipped = groupByDay([trip], DENVER, { first: '2026-12-01', last: '2026-12-29' });
    expect([...clipped.keys()]).toEqual(['2026-12-28', '2026-12-29']);
  });

  it('lists a trip under today when it started before the window', () => {
    const now = at('2026-12-29T20:00:00Z');
    const sections = listSections({ occurrences: [trip], overdue: [] }, DENVER, now, { first: '2026-12-29', last: '2026-12-31' });
    expect(sections.map((s) => [s.kind, s.date])).toEqual([['today', '2026-12-29'], ['tomorrow', '2026-12-30']]);
  });

  it('counts an ongoing trip as today and says so on the upcoming card', () => {
    const now = at('2026-12-29T20:00:00Z');
    expect(badgeCount({ occurrences: [timed], overdue: [] }, DENVER, now)).toBe(1);
    expect(upcomingWhen(timed, DENVER, now, en)).toBe('Today All day');
    expect(upcomingWhen(timed, DENVER, at('2026-12-27T20:00:00Z'), zh)).toBe('明天 09:00');
  });
});

describe('done toggle', () => {
  it('flips the status, on the one occurrence of a repeating task', () => {
    expect(doneToggleInput({ itemId: 'ag_1', occurrence: '2026-12-15', repeating: false, status: 'open' }))
      .toEqual({ id: 'ag_1', patch: { status: 'done' } });
    expect(doneToggleInput({ itemId: 'ag_1', occurrence: '2026-12-15', repeating: true, status: 'done' }))
      .toEqual({ id: 'ag_1', occurrence: '2026-12-15', scope: 'this', patch: { status: 'open' } });
  });
});

describe('events and tasks', () => {
  const now = at('2026-12-11T20:00:00Z'); // 13:00 Dec 11 in Denver
  const results = occ({ itemId: 'ev', title: 'Results', start: '2026-12-11T18:00', startAt: at('2026-12-12T01:00:00Z') });

  it('keeps an event out of the overdue section even when the server says so, and counts it today', () => {
    const due = occ({ itemId: 'due', kind: 'task', overdue: true, startAt: at('2026-12-10T16:00:00Z') });
    const result = { occurrences: [results], overdue: [due, { ...results, overdue: true }] };
    const sections = listSections(result, DENVER, now);
    expect(sections.map((s) => [s.kind, s.rows.map((o) => o.itemId)])).toEqual([['overdue', ['due']], ['today', ['ev']]]);
    expect(badgeCount(result, DENVER, now)).toBe(2);
  });

  it('drops an event from the badge once it ends but keeps an open task due today', () => {
    const standup = occ({ itemId: 'su', startAt: at('2026-12-11T16:00:00Z'), endAt: at('2026-12-11T16:30:00Z') });
    const lunch = occ({ itemId: 'lu', startAt: at('2026-12-11T19:30:00Z'), endAt: at('2026-12-11T20:30:00Z') });
    const holiday = occ({ itemId: 'ho', allDay: true, start: '2026-12-11', startAt: at('2026-12-11T07:00:00Z') });
    const report = occ({ itemId: 'rp', kind: 'task', startAt: at('2026-12-11T17:00:00Z') });
    expect(badgeCount({ occurrences: [standup, lunch, holiday, report], overdue: [] }, DENVER, now)).toBe(3);
  });

  it('leaves a done task out of the badge', () => {
    const done = occ({ itemId: 'done', kind: 'task', status: 'done', startAt: at('2026-12-11T22:00:00Z') });
    expect(badgeCount({ occurrences: [results, done], overdue: [] }, DENVER, now)).toBe(1);
  });
});

describe('continuous list', () => {
  const now = at('2026-12-11T20:00:00Z'); // 13:00 Dec 11 in Denver
  const due = occ({ itemId: 'due', kind: 'task', occurrence: '2026-12-09', start: '2026-12-09T17:00', overdue: true, startAt: at('2026-12-10T00:00:00Z') });
  const grant = occ({ itemId: 'grant', kind: 'task', occurrence: '2026-11-20', overdue: true, startAt: at('2026-11-21T00:00:00Z') });
  const ethics = occ({ itemId: 'ethics', kind: 'task', occurrence: '2026-10-28', allDay: true, start: '2026-10-28', overdue: true, startAt: at('2026-10-28T06:00:00Z') });
  const next = occ({ itemId: 'next', startAt: at('2026-12-12T17:00:00Z') });
  const trip = occ({ itemId: 'trip', occurrence: '2026-12-31', allDay: true, start: '2026-12-31', end: '2027-01-01', startAt: at('2026-12-31T07:00:00Z') });
  const chunk = (occurrences: AgendaOccurrenceInfo[]) => ({ occurrences, items: [], overdue: [due, grant, ethics] });

  it('loads two months back to three ahead, one query per month', () => {
    const span = initialSpan({ year: 2026, month: 12 });
    expect(spanMonths(span).map((m) => `${m.year}-${m.month}`)).toEqual(['2026-10', '2026-11', '2026-12', '2027-1', '2027-2', '2027-3']);
    const range = monthRange({ year: 2026, month: 12 }, DENVER);
    expect(new Date(range.from).toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(new Date(range.to).toISOString()).toBe('2027-01-01T07:00:00.000Z');
  });

  it('grows two months at an edge and stretches to reach a far month', () => {
    const span = initialSpan({ year: 2026, month: 12 });
    expect(growSpan(span, 'before').first).toEqual({ year: 2026, month: 8 });
    expect(growSpan(span, 'after').last).toEqual({ year: 2027, month: 5 });
    expect(spanWith(span, { year: 2025, month: 11 })).toEqual({ first: { year: 2025, month: 11 }, last: span.last });
    expect(spanWith(span, { year: 2027, month: 7 })).toEqual({ first: span.first, last: { year: 2027, month: 7 } });
    expect(spanWith(span, { year: 2027, month: 1 })).toBe(span);
  });

  it('merges month chunks, each occurrence and item once', () => {
    const item = { id: 'trip' } as never;
    const merged = mergeChunks([undefined, { ...chunk([next, trip]), items: [item] }, { ...chunk([trip]), items: [item] }]);
    expect(merged.occurrences.map((o) => o.itemId)).toEqual(['next', 'trip']);
    expect(merged.items).toHaveLength(1);
    expect(merged.overdue.map((o) => o.itemId)).toEqual(['due', 'grant', 'ethics']);
    expect(mergeChunks([undefined, undefined])).toEqual({ occurrences: [], items: [], overdue: [] });
  });

  it('lays out each month by day: overdue in place, today always, a month spanning trip on both sides', () => {
    const span = { first: { year: 2026, month: 11 }, last: { year: 2027, month: 2 } };
    const months = timelineMonths(span, [undefined, chunk([due, next, trip]), chunk([trip]), chunk([])], DENVER, now);
    const view = months.map((m) => [m.key, m.loaded, m.days.map((d) => [d.kind, d.date, d.rows.map((o) => o.itemId).join()])]);
    expect(view).toEqual([
      ['2026-11', false, []],
      ['2026-12', true, [['date', '2026-12-09', 'due'], ['today', '2026-12-11', ''], ['tomorrow', '2026-12-12', 'next'], ['date', '2026-12-31', 'trip']]],
      ['2027-01', true, [['date', '2027-01-01', 'trip']]],
      ['2027-02', true, []],
    ]);
  });

  it('names the month at the top of the scroll', () => {
    const tops = [{ key: '2026-10', top: 12 }, { key: '2026-11', top: 800 }, { key: '2026-12', top: 1500 }];
    expect(monthAtScroll(tops, 0)).toBe('2026-10');
    expect(monthAtScroll(tops, 798)).toBe('2026-10');
    expect(monthAtScroll(tops, 799.5)).toBe('2026-11'); // a pixel of slack for rounding
    expect(monthAtScroll(tops, 800)).toBe('2026-11');
    expect(monthAtScroll(tops, 4000)).toBe('2026-12');
    expect(monthAtScroll([], 0)).toBeNull();
  });

  it('counts overdue tasks for the overdue line, earliest first', () => {
    const event = { ...next, overdue: true, startAt: at('2026-09-01T00:00:00Z') };
    expect(overdueBar({ overdue: [due, grant, ethics, event] }, DENVER)).toEqual({ count: 3, date: '2026-10-28' });
    expect(overdueBar({ overdue: [] }, DENVER)).toBeNull();
    expect(overdueBar(undefined, DENVER)).toBeNull();
  });

  it('jumps to today in the current month, else to the month, and loads the month a jump needs', () => {
    const today = { year: 2026, month: 12 };
    expect(listJumpFor(today, today)).toEqual({ kind: 'today' });
    expect(listJumpFor({ year: 2027, month: 2 }, today)).toEqual({ kind: 'month', month: { year: 2027, month: 2 } });
    expect(jumpMonth({ kind: 'today' }, today)).toEqual(today);
    expect(jumpMonth({ kind: 'date', date: '2026-10-28' }, today)).toEqual({ year: 2026, month: 10 });
    expect(jumpMonth({ kind: 'month', month: { year: 2027, month: 2 } }, today)).toEqual({ year: 2027, month: 2 });
  });
});
