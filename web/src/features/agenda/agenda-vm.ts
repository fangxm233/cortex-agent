import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { formatSpan, type TimeLang } from '@/i18n/time-format';
import {
  addDays, clockKey, dateKey, parseDateKey, weekdayOf, zonedDateKey, zonedOffsetEqual, zonedParts, zonedToEpoch,
} from '@/lib/zoned-time';
import type { AgendaItemInfo, AgendaListResult, AgendaOccurrenceInfo, AgendaUpdateInput } from './agenda-types';

// Calendar math and display labels for the agenda views. Everything is computed in a display time
// zone (the device's) from the occurrences' epochs, so the views never depend on the browser's
// own local-time functions and the tests pin any zone they like.

export type WeekStart = 0 | 1;

export interface MonthCursor {
  year: number;
  month: number; // 1..12
}

export interface GridDay {
  date: string;
  day: number;
  weekday: number;
  inMonth: boolean;
  today: boolean;
}

export const AOE_ZONE = 'Etc/GMT+12';
export const MAX_CHIPS_PER_DAY = 3;

/** Chinese weeks start on Monday, English ones on Sunday. */
export function weekStartFor(lang: TimeLang): WeekStart {
  return lang === 'zh' ? 1 : 0;
}

export function monthOf(epoch: number, timeZone: string): MonthCursor {
  const { year, month } = zonedParts(epoch, timeZone);
  return { year, month };
}

export function shiftMonth(cursor: MonthCursor, delta: number): MonthCursor {
  const index = cursor.year * 12 + (cursor.month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

export function sameMonth(a: MonthCursor, b: MonthCursor): boolean {
  return a.year === b.year && a.month === b.month;
}

function monthStart(cursor: MonthCursor): string {
  return dateKey({ ...cursor, day: 1 });
}

function monthEnd(cursor: MonthCursor): string {
  return addDays(monthStart(shiftMonth(cursor, 1)), -1);
}

/** Whole weeks covering the month, first cell on `weekStart`. */
export function monthGrid(cursor: MonthCursor, weekStart: WeekStart, todayKey: string): GridDay[] {
  const first = monthStart(cursor);
  const last = monthEnd(cursor);
  const lead = (weekdayOf(first) - weekStart + 7) % 7;
  const trail = (weekStart + 6 - weekdayOf(last) + 7) % 7;
  const start = addDays(first, -lead);
  const cells = lead + Number(last.slice(8)) + trail;
  return Array.from({ length: cells }, (_, i) => {
    const date = addDays(start, i);
    const parts = parseDateKey(date)!;
    return {
      date, day: parts.day, weekday: weekdayOf(date),
      inMonth: parts.month === cursor.month, today: date === todayKey,
    };
  });
}

/** Epoch range [from, to) covering the given dates in `timeZone`. */
export function dateRange(firstDate: string, lastDate: string, timeZone: string): { from: number; to: number } {
  return { from: zonedToEpoch(firstDate, '00:00', timeZone), to: zonedToEpoch(addDays(lastDate, 1), '00:00', timeZone) };
}

export function gridRange(grid: GridDay[], timeZone: string): { from: number; to: number } {
  return dateRange(grid[0].date, grid[grid.length - 1].date, timeZone);
}

/** The dates a view shows, inclusive. */
export interface DayWindow {
  first: string;
  last: string;
}

export function gridWindow(grid: GridDay[]): DayWindow {
  return { first: grid[0].date, last: grid[grid.length - 1].date };
}

/** Weekday headers in grid order. */
export function weekdayHeaders(weekStart: WeekStart, L: Vocab): string[] {
  const names = L.agWeekdaysShort.split(',');
  return Array.from({ length: 7 }, (_, i) => names[(weekStart + i) % 7]);
}

export function monthTitle(cursor: MonthCursor, L: Vocab): string {
  return fmt(L.agMonthTitle, { month: L.agMonthsLong.split(',')[cursor.month - 1], year: cursor.year });
}

/** The overdue list as shown: deadlines only (events and milestones are never overdue). */
function overdueDeadlines(result: Pick<AgendaListResult, 'overdue'>): AgendaOccurrenceInfo[] {
  return result.overdue.filter((o) => o.kind === 'deadline');
}

export function occurrenceKey(o: Pick<AgendaOccurrenceInfo, 'itemId' | 'occurrence'>): string {
  return `${o.itemId}@${o.occurrence}`;
}

/** The display-zone day an occurrence falls on; an all-day item keeps its own date. */
export function occurrenceDay(o: AgendaOccurrenceInfo, timeZone: string): string {
  return o.allDay ? o.start.slice(0, 10) : zonedDateKey(o.startAt, timeZone);
}

/** The last display-zone day an occurrence covers. An all-day item ends on its own end date; a timed
 *  one on the day its end falls in, where an end at midnight closes the day before. */
function lastDay(o: AgendaOccurrenceInfo, timeZone: string): string {
  if (o.allDay) return (o.end ?? o.start).slice(0, 10);
  if (o.kind !== 'event' || o.endAt == null || o.endAt <= o.startAt) return occurrenceDay(o, timeZone);
  return zonedDateKey(o.endAt - 1, timeZone);
}

/** Every day an occurrence covers, from its start day to its end day, kept inside `window` when given. */
export function occurrenceDays(o: AgendaOccurrenceInfo, timeZone: string, window?: DayWindow): string[] {
  const start = occurrenceDay(o, timeZone);
  const end = lastDay(o, timeZone);
  const first = window && window.first > start ? window.first : start;
  const last = window && window.last < end ? window.last : end;
  const days: string[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

/** True on the days after an occurrence's first: it shows there all-day style, without a start time. */
export function continuesOn(o: AgendaOccurrenceInfo, date: string, timeZone: string): boolean {
  return occurrenceDay(o, timeZone) < date;
}

function coversDay(o: AgendaOccurrenceInfo, date: string, timeZone: string): boolean {
  return occurrenceDay(o, timeZone) <= date && date <= lastDay(o, timeZone);
}

/** All-day items (and continuations) first, then by start time. */
function dayComparator(date: string, timeZone: string) {
  const allDayStyle = (o: AgendaOccurrenceInfo) => o.allDay || continuesOn(o, date, timeZone);
  return (a: AgendaOccurrenceInfo, b: AgendaOccurrenceInfo): number => {
    const styleA = allDayStyle(a);
    if (styleA !== allDayStyle(b)) return styleA ? -1 : 1;
    return a.startAt - b.startAt || a.title.localeCompare(b.title);
  };
}

/** Each day's occurrences; a multi-day one is listed on every day it covers inside `window`. */
export function groupByDay(list: AgendaOccurrenceInfo[], timeZone: string, window?: DayWindow): Map<string, AgendaOccurrenceInfo[]> {
  const days = new Map<string, AgendaOccurrenceInfo[]>();
  for (const o of list) {
    for (const day of occurrenceDays(o, timeZone, window)) days.set(day, [...(days.get(day) ?? []), o]);
  }
  const ordered = [...days.keys()].sort();
  return new Map(ordered.map((day) => [day, [...days.get(day)!].sort(dayComparator(day, timeZone))]));
}

export interface DayChips {
  chips: AgendaOccurrenceInfo[];
  more: number;
}

export function dayChips(list: AgendaOccurrenceInfo[] | undefined, max = MAX_CHIPS_PER_DAY): DayChips {
  const all = list ?? [];
  // A day that would show "+1" shows the item instead: the "+N" row costs the same space.
  if (all.length <= max) return { chips: all, more: 0 };
  return { chips: all.slice(0, max - 1), more: all.length - (max - 1) };
}

export type SectionKind = 'overdue' | 'today' | 'tomorrow' | 'date';

export interface ListSection {
  key: string;
  kind: SectionKind;
  date?: string;
  rows: AgendaOccurrenceInfo[];
}

/** Overdue deadlines first, then one section per day; an overdue occurrence is listed once. */
export function listSections(result: Pick<AgendaListResult, 'occurrences' | 'overdue'>, timeZone: string, now: number,
  window?: DayWindow): ListSection[] {
  const today = zonedDateKey(now, timeZone);
  const tomorrow = addDays(today, 1);
  const overdue = overdueDeadlines(result);
  const overdueKeys = new Set(overdue.map(occurrenceKey));
  const sections: ListSection[] = [];
  if (overdue.length) {
    sections.push({ key: 'overdue', kind: 'overdue', rows: [...overdue].sort((a, b) => a.startAt - b.startAt) });
  }
  const rest = result.occurrences.filter((o) => !overdueKeys.has(occurrenceKey(o)));
  for (const [date, rows] of groupByDay(rest, timeZone, window)) {
    const kind: SectionKind = date === today ? 'today' : date === tomorrow ? 'tomorrow' : 'date';
    sections.push({ key: date, kind, date, rows });
  }
  return sections;
}

// ── The continuous list ──────────────────────────────────────────────────────────────────
// The list runs through past and future months as one scroll. It loads whole months, one query
// each (the server caps what one query returns), from two months back to three ahead at first,
// and grows at whichever edge the reader nears.

/** The months the list holds, inclusive. */
export interface MonthSpan {
  first: MonthCursor;
  last: MonthCursor;
}

export const LIST_MONTHS_BEFORE = 2;
export const LIST_MONTHS_AFTER = 3;
export const LIST_GROW_MONTHS = 2;

function monthIndex(cursor: MonthCursor): number {
  return cursor.year * 12 + cursor.month - 1;
}

/** `2026-12`: a month's key, as its days begin. */
export function monthKey(cursor: MonthCursor): string {
  return monthStart(cursor).slice(0, 7);
}

/** The month of a `YYYY-MM-DD` or `YYYY-MM` key. */
export function monthOfKey(key: string): MonthCursor {
  return { year: Number(key.slice(0, 4)), month: Number(key.slice(5, 7)) };
}

export function initialSpan(today: MonthCursor): MonthSpan {
  return { first: shiftMonth(today, -LIST_MONTHS_BEFORE), last: shiftMonth(today, LIST_MONTHS_AFTER) };
}

export function spanMonths(span: MonthSpan): MonthCursor[] {
  const count = monthIndex(span.last) - monthIndex(span.first) + 1;
  return Array.from({ length: count }, (_, i) => shiftMonth(span.first, i));
}

export function growSpan(span: MonthSpan, edge: 'before' | 'after', count = LIST_GROW_MONTHS): MonthSpan {
  return edge === 'before' ? { ...span, first: shiftMonth(span.first, -count) } : { ...span, last: shiftMonth(span.last, count) };
}

/** The span stretched to hold `month`; the same span when it already does. */
export function spanWith(span: MonthSpan, month: MonthCursor): MonthSpan {
  if (monthIndex(month) < monthIndex(span.first)) return { ...span, first: month };
  if (monthIndex(month) > monthIndex(span.last)) return { ...span, last: month };
  return span;
}

/** One month's query: its first day 00:00 to the next month's, in the display zone. */
export function monthRange(month: MonthCursor, timeZone: string): { from: number; to: number } {
  return dateRange(monthStart(month), monthEnd(month), timeZone);
}

/** The months' answers as one: each occurrence once (a multi-day one comes back from every month it
 *  overlaps), each item once, and the overdue list from any month, since it ignores the range. */
export function mergeChunks(chunks: (AgendaListResult | undefined)[]): AgendaListResult {
  const occurrences = new Map<string, AgendaOccurrenceInfo>();
  const items = new Map<string, AgendaItemInfo>();
  const loaded = chunks.filter((chunk): chunk is AgendaListResult => !!chunk);
  for (const chunk of loaded) {
    for (const o of chunk.occurrences) occurrences.set(occurrenceKey(o), o);
    for (const item of chunk.items) items.set(item.id, item);
  }
  return {
    occurrences: [...occurrences.values()].sort((a, b) => a.startAt - b.startAt),
    items: [...items.values()],
    overdue: loaded[0]?.overdue ?? [],
  };
}

export interface TimelineMonth {
  key: string;
  month: MonthCursor;
  /** False until the month's query answers. */
  loaded: boolean;
  /** The days with items; today is there even without any, as the list's home. */
  days: ListSection[];
}

function daySection(date: string, rows: AgendaOccurrenceInfo[], today: string): ListSection {
  const kind: SectionKind = date === today ? 'today' : date === addDays(today, 1) ? 'tomorrow' : 'date';
  return { key: date, kind, date, rows };
}

function monthDays(byDay: Map<string, AgendaOccurrenceInfo[]>, key: string, today: string): ListSection[] {
  const dates = [...byDay.keys()].filter((date) => date.startsWith(key));
  if (today.startsWith(key) && !byDay.has(today)) dates.push(today);
  return dates.sort().map((date) => daySection(date, byDay.get(date) ?? [], today));
}

/** The list as months of days, `chunks` lined up with `spanMonths(span)`. A past-due deadline sits on
 *  its own day (the row shows it overdue), so there is no separate overdue group. */
export function timelineMonths(span: MonthSpan, chunks: (AgendaListResult | undefined)[], timeZone: string,
  now: number): TimelineMonth[] {
  const window = { first: monthStart(span.first), last: monthEnd(span.last) };
  const byDay = groupByDay(mergeChunks(chunks).occurrences, timeZone, window);
  const today = zonedDateKey(now, timeZone);
  return spanMonths(span).map((month, i) => {
    const key = monthKey(month);
    const loaded = chunks[i] !== undefined;
    return { key, month, loaded, days: loaded ? monthDays(byDay, key, today) : [] };
  });
}

/** The month at the top of the list: the last one whose section starts at or above `scrollTop`.
 *  `tops`: each month section's offset in the list, in order. */
export function monthAtScroll(tops: { key: string; top: number }[], scrollTop: number): string | null {
  let current = tops[0]?.key ?? null;
  for (const entry of tops) {
    if (entry.top > scrollTop + 1) break;
    current = entry.key;
  }
  return current;
}

export interface OverdueBar {
  count: number;
  /** The earliest overdue deadline's day: where the bar scrolls to. */
  date: string;
}

/** The bar above today that keeps overdue deadlines in sight; null when nothing is overdue. */
export function overdueBar(result: Pick<AgendaListResult, 'overdue'> | undefined, timeZone: string): OverdueBar | null {
  const overdue = result ? overdueDeadlines(result) : [];
  if (!overdue.length) return null;
  const earliest = overdue.reduce((a, b) => (b.startAt < a.startAt ? b : a));
  return { count: overdue.length, date: occurrenceDay(earliest, timeZone) };
}

/** Where the list scrolls to: today's group, a month's start, or a day (the earliest overdue). */
export type ListJump = { kind: 'today' } | { kind: 'month'; month: MonthCursor } | { kind: 'date'; date: string };

/** Opening the list on `cursor`: today's group in the current month, else the month's start. */
export function listJumpFor(cursor: MonthCursor, today: MonthCursor): ListJump {
  return sameMonth(cursor, today) ? { kind: 'today' } : { kind: 'month', month: cursor };
}

/** The month a jump needs loaded. */
export function jumpMonth(jump: ListJump, today: MonthCursor): MonthCursor {
  if (jump.kind === 'today') return today;
  return jump.kind === 'month' ? jump.month : monthOfKey(jump.date);
}

/** `Mon, Dec 14` · `12月14日 周一`. */
export function dateLabel(date: string, L: Vocab): string {
  const parts = parseDateKey(date);
  if (!parts) return date;
  return fmt(L.agDateLabel, {
    month: L.timeMonths.split(',')[parts.month - 1], day: parts.day,
    weekday: L.agWeekdaysShort.split(',')[weekdayOf(date)],
  });
}

export function sectionLabel(section: ListSection, L: Vocab): string {
  const words: Record<SectionKind, () => string> = {
    overdue: () => L.agOverdue,
    today: () => `${L.timeToday} · ${dateLabel(section.date ?? '', L)}`,
    tomorrow: () => `${L.agTomorrow} · ${dateLabel(section.date ?? '', L)}`,
    date: () => dateLabel(section.date ?? '', L),
  };
  return words[section.kind]();
}

/** `Today` · `Tomorrow` · `Mon, Dec 14` for the occurrence's day in the display zone. */
export function relativeDay(o: AgendaOccurrenceInfo, timeZone: string, now: number, L: Vocab): string {
  const date = occurrenceDay(o, timeZone);
  const today = zonedDateKey(now, timeZone);
  if (date === today) return L.timeToday;
  return date === addDays(today, 1) ? L.agTomorrow : dateLabel(date, L);
}

/** Start clock in the display zone; all-day items read as such. */
export function startClock(o: AgendaOccurrenceInfo, timeZone: string, L: Vocab): string {
  return o.allDay ? L.agAllDay : clockKey(zonedParts(o.startAt, timeZone));
}

/** `12-09 17:00`: the start clock with its day, for rows listed away from their day (overdue). */
export function datedClock(o: AgendaOccurrenceInfo, timeZone: string, L: Vocab): string {
  return `${occurrenceDay(o, timeZone).slice(5)} ${startClock(o, timeZone, L)}`;
}

/** `14:00–15:30` for a timed event with an end, else the start clock. */
export function clockSpan(o: AgendaOccurrenceInfo, timeZone: string, L: Vocab): string {
  if (o.allDay || o.endAt == null || o.kind !== 'event') return startClock(o, timeZone, L);
  return `${startClock(o, timeZone, L)}–${clockKey(zonedParts(o.endAt, timeZone))}`;
}

/** Short name of a zone: `AoE`, `UTC`, `UTC+8` for Etc offsets, else the city. */
export function zoneShortName(timeZone: string, L: Vocab): string {
  if (timeZone === AOE_ZONE) return L.agTzAoeShort;
  const etc = /^Etc\/GMT([+-])(\d+)$/.exec(timeZone);
  if (etc) return `UTC${etc[1] === '+' ? '−' : '+'}${etc[2]}`;
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 'UTC';
  return (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ');
}

/**
 * The item's own wall clock when its zone reads differently from the display zone at that instant:
 * `12-04 23:59 AoE`. Null for all-day items and for zones that agree.
 */
export function originalZoneLabel(o: AgendaOccurrenceInfo, displayZone: string, L: Vocab): string | null {
  if (o.allDay || o.timezone === displayZone || zonedOffsetEqual(o.startAt, o.timezone, displayZone)) return null;
  const [date, clock = ''] = o.start.split('T');
  return `${date.slice(5)} ${clock} ${zoneShortName(o.timezone, L)}`;
}

/** `in 3h` · `3小时后` ahead of a deadline or a milestone, `overdue 2d` · `逾期 2天` past an open deadline;
 *  '' for events, done deadlines and milestones already past (a milestone is never overdue). */
export function occurrenceCountdown(o: AgendaOccurrenceInfo, now: number, L: Vocab, lang: TimeLang): string {
  if (o.kind === 'event' || o.status === 'done') return '';
  const ahead = o.startAt > now;
  if (!ahead && o.kind === 'milestone') return '';
  const span = formatSpan(Math.abs(o.startAt - now), lang);
  return ahead ? fmt(L.timeUntil, { span }) : fmt(L.agOverdueBy, { span });
}

/** Open occurrences today plus overdue deadlines, for the top-bar badge. */
export function badgeCount(result: Pick<AgendaListResult, 'occurrences' | 'overdue'> | undefined, timeZone: string, now: number): number {
  if (!result) return 0;
  const today = zonedDateKey(now, timeZone);
  const overdue = new Set(overdueDeadlines(result).map(occurrenceKey));
  const todays = result.occurrences.filter((o) => o.status === 'open' && !overdue.has(occurrenceKey(o))
    && coversDay(o, today, timeZone));
  return todays.length + overdue.size;
}

function stillAhead(o: AgendaOccurrenceInfo, now: number): boolean {
  if (o.allDay) return (o.end ?? o.start).slice(0, 10) >= zonedDateKey(now, o.timezone);
  return (o.endAt ?? o.startAt) >= now;
}

/** When an upcoming item happens, for the project card: `Today 14:00`, `Tomorrow All day`; one already
 *  under way since an earlier day reads as today, all day. */
export function upcomingWhen(o: AgendaOccurrenceInfo, timeZone: string, now: number, L: Vocab): string {
  const today = zonedDateKey(now, timeZone);
  if (continuesOn(o, today, timeZone)) return `${L.timeToday} ${L.agAllDay}`;
  return `${relativeDay(o, timeZone, now, L)} ${startClock(o, timeZone, L)}`;
}

/** The next `limit` open occurrences from now on (overdue deadlines lead). */
export function upcoming(result: Pick<AgendaListResult, 'occurrences' | 'overdue'> | undefined, now: number, limit: number): AgendaOccurrenceInfo[] {
  if (!result) return [];
  const lead = overdueDeadlines(result);
  const overdue = new Set(lead.map(occurrenceKey));
  const next = result.occurrences.filter((o) => o.status === 'open' && !overdue.has(occurrenceKey(o)) && stillAhead(o, now));
  return [...lead, ...next.sort((a, b) => a.startAt - b.startAt)].slice(0, limit);
}

/** What a done toggle needs to know about a deadline occurrence. */
export type DoneSubject = Pick<AgendaOccurrenceInfo, 'itemId' | 'occurrence' | 'repeating' | 'status'>;

/** The update every done toggle sends (list checkbox, month chip, editor): the flipped status, on the
 *  one occurrence of a repeating deadline and never asking for a scope. */
export function doneToggleInput(o: DoneSubject): AgendaUpdateInput {
  const patch = { status: o.status === 'done' ? 'open' as const : 'done' as const };
  return o.repeating ? { id: o.itemId, occurrence: o.occurrence, scope: 'this', patch } : { id: o.itemId, patch };
}

