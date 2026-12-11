import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { formatSpan, type TimeLang } from '@/i18n/time-format';
import {
  addDays, clockKey, dateKey, parseDateKey, weekdayOf, zonedDateKey, zonedOffsetEqual, zonedParts, zonedToEpoch,
} from '@/lib/zoned-time';
import type { AgendaListResult, AgendaOccurrenceInfo } from './agenda-types';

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

/** The list view's window: the cursor month, from today on when the cursor is this month. */
export function listRange(cursor: MonthCursor, timeZone: string, now: number): { from: number; to: number } {
  const today = zonedDateKey(now, timeZone);
  const first = sameMonth(cursor, monthOf(now, timeZone)) ? today : monthStart(cursor);
  return dateRange(first, monthEnd(cursor), timeZone);
}

/** Weekday headers in grid order. */
export function weekdayHeaders(weekStart: WeekStart, L: Vocab): string[] {
  const names = L.agWeekdaysShort.split(',');
  return Array.from({ length: 7 }, (_, i) => names[(weekStart + i) % 7]);
}

export function monthTitle(cursor: MonthCursor, L: Vocab): string {
  return fmt(L.agMonthTitle, { month: L.agMonthsLong.split(',')[cursor.month - 1], year: cursor.year });
}

export function occurrenceKey(o: Pick<AgendaOccurrenceInfo, 'itemId' | 'occurrence'>): string {
  return `${o.itemId}@${o.occurrence}`;
}

/** The display-zone day an occurrence falls on; an all-day item keeps its own date. */
export function occurrenceDay(o: AgendaOccurrenceInfo, timeZone: string): string {
  return o.allDay ? o.start.slice(0, 10) : zonedDateKey(o.startAt, timeZone);
}

function compareOccurrences(a: AgendaOccurrenceInfo, b: AgendaOccurrenceInfo): number {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return a.startAt - b.startAt || a.title.localeCompare(b.title);
}

export function sortOccurrences(list: AgendaOccurrenceInfo[]): AgendaOccurrenceInfo[] {
  return [...list].sort(compareOccurrences);
}

export function groupByDay(list: AgendaOccurrenceInfo[], timeZone: string): Map<string, AgendaOccurrenceInfo[]> {
  const days = new Map<string, AgendaOccurrenceInfo[]>();
  for (const o of list) {
    const day = occurrenceDay(o, timeZone);
    days.set(day, [...(days.get(day) ?? []), o]);
  }
  const ordered = [...days.keys()].sort();
  return new Map(ordered.map((day) => [day, sortOccurrences(days.get(day)!)]));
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
export function listSections(result: Pick<AgendaListResult, 'occurrences' | 'overdue'>, timeZone: string, now: number): ListSection[] {
  const today = zonedDateKey(now, timeZone);
  const tomorrow = addDays(today, 1);
  const overdueKeys = new Set(result.overdue.map(occurrenceKey));
  const sections: ListSection[] = [];
  if (result.overdue.length) {
    sections.push({ key: 'overdue', kind: 'overdue', rows: [...result.overdue].sort((a, b) => a.startAt - b.startAt) });
  }
  const rest = result.occurrences.filter((o) => !overdueKeys.has(occurrenceKey(o)));
  for (const [date, rows] of groupByDay(rest, timeZone)) {
    const kind: SectionKind = date === today ? 'today' : date === tomorrow ? 'tomorrow' : 'date';
    sections.push({ key: date, kind, date, rows });
  }
  return sections;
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
  if (o.allDay || o.endAt == null || o.kind === 'deadline') return startClock(o, timeZone, L);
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

/** `in 3h` · `3小时后` before the due time, `overdue 2d` · `逾期 2天` after; '' when done. */
export function deadlineCountdown(o: AgendaOccurrenceInfo, now: number, L: Vocab, lang: TimeLang): string {
  if (o.kind !== 'deadline' || o.status === 'done') return '';
  const span = formatSpan(Math.abs(o.startAt - now), lang);
  return o.startAt > now ? fmt(L.timeUntil, { span }) : fmt(L.agOverdueBy, { span });
}

/** Open occurrences today plus overdue deadlines, for the top-bar badge. */
export function badgeCount(result: Pick<AgendaListResult, 'occurrences' | 'overdue'> | undefined, timeZone: string, now: number): number {
  if (!result) return 0;
  const today = zonedDateKey(now, timeZone);
  const overdue = new Set(result.overdue.map(occurrenceKey));
  const todays = result.occurrences.filter((o) => o.status === 'open' && !overdue.has(occurrenceKey(o))
    && occurrenceDay(o, timeZone) === today);
  return todays.length + overdue.size;
}

function stillAhead(o: AgendaOccurrenceInfo, now: number): boolean {
  if (o.allDay) return (o.end ?? o.start).slice(0, 10) >= zonedDateKey(now, o.timezone);
  return (o.endAt ?? o.startAt) >= now;
}

/** The next `limit` open occurrences from now on (overdue deadlines lead). */
export function upcoming(result: Pick<AgendaListResult, 'occurrences' | 'overdue'> | undefined, now: number, limit: number): AgendaOccurrenceInfo[] {
  if (!result) return [];
  const overdue = new Set(result.overdue.map(occurrenceKey));
  const next = result.occurrences.filter((o) => o.status === 'open' && !overdue.has(occurrenceKey(o)) && stillAhead(o, now));
  return [...result.overdue, ...next.sort((a, b) => a.startAt - b.startAt)].slice(0, limit);
}
