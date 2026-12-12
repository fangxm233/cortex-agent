// Repeating items: the original dates a rule produces, and the concrete occurrences (after
// exdates and overrides) inside a time window. Dates are generated in the item's own wall clock and
// converted to instants one by one, which is what keeps a 10:00 meeting at 10:00 across DST.

import type { AgendaDatedItem, AgendaRepeat, AgendaStatus } from '@core/types/agenda.js';
import {
  addDays, datePart, dayNumber, epochToWall, formatWall, isValidDate, parseWall, timePart, wallToEpoch, weekdayOf,
} from './zoned-time.js';

export const MAX_OCCURRENCES = 500;
/** Hard stop for rules that never terminate on their own (no until/count). */
const MAX_STEPS = 200_000;
const MAX_YEAR = 9999;
const ALL_DAY_ANCHOR = 'T09:00';

/** The fields expansion reads. */
export type SeriesShape = Pick<AgendaDatedItem,
  'kind' | 'title' | 'allDay' | 'start' | 'end' | 'timezone' | 'repeat' | 'exdates' | 'overrides' | 'status' | 'location' | 'notes'>;

export interface Occurrence {
  /** Original date: the occurrence key. */
  date: string;
  start: string;
  end?: string;
  startAt: number;
  endAt?: number;
  /** What reminders count back from: the start, or 09:00 of an all-day date. */
  anchorAt: number;
  /** When an open deadline turns overdue: its time, or the end of its all-day date. */
  dueAt: number;
  title: string;
  location?: string;
  notes?: string;
  status: AgendaStatus;
  overridden: boolean;
}

function* dailyDates(start: string, r: AgendaRepeat): Generator<string> {
  for (let k = 0; ; k += 1) yield addDays(start, k * r.interval);
}

/** Weeks run Monday to Sunday (RFC 5545's default week start). */
function* weeklyDates(start: string, r: AgendaRepeat): Generator<string> {
  const days = [...new Set(r.weekdays?.length ? r.weekdays : [weekdayOf(start)])]
    .map((wd) => (wd + 6) % 7)
    .sort((a, b) => a - b);
  const monday = addDays(start, -((weekdayOf(start) + 6) % 7));
  for (let w = 0; ; w += r.interval) {
    for (const offset of days) {
      const date = addDays(monday, w * 7 + offset);
      if (date >= start) yield date;
    }
  }
}

function* monthlyDates(start: string, r: AgendaRepeat): Generator<string> {
  const s = parseWall(start)!;
  for (let k = 0; ; k += 1) {
    const index = s.m - 1 + k * r.interval;
    const y = s.y + Math.floor(index / 12);
    const m = (index % 12) + 1;
    if (y > MAX_YEAR) return;
    if (isValidDate(y, m, s.d)) yield formatWall({ y, m, d: s.d, hh: 0, mm: 0, dateOnly: true });
  }
}

function* yearlyDates(start: string, r: AgendaRepeat): Generator<string> {
  const s = parseWall(start)!;
  for (let y = s.y; y <= MAX_YEAR; y += r.interval) {
    if (isValidDate(y, s.m, s.d)) yield formatWall({ y, m: s.m, d: s.d, hh: 0, mm: 0, dateOnly: true });
  }
}

const GENERATORS: Record<AgendaRepeat['freq'], (start: string, r: AgendaRepeat) => Generator<string>> = {
  daily: dailyDates,
  weekly: weeklyDates,
  monthly: monthlyDates,
  yearly: yearlyDates,
};

/** Original occurrence dates in order, honouring until/count but not exdates. */
export function* seriesDates(item: Pick<AgendaDatedItem, 'start' | 'repeat'>): Generator<string> {
  const first = datePart(item.start);
  const r = item.repeat;
  if (!r) {
    yield first;
    return;
  }
  let n = 0;
  for (const date of GENERATORS[r.freq](first, r)) {
    n += 1;
    if ((r.until && date > r.until) || (r.count && n > r.count) || n > MAX_STEPS) return;
    yield date;
  }
}

/** True when `date` is one of the rule's original dates. */
export function isSeriesDate(item: Pick<AgendaDatedItem, 'start' | 'repeat'>, date: string): boolean {
  for (const d of seriesDates(item)) {
    if (d >= date) return d === date;
  }
  return false;
}

/** Zero-based position of `date` in the series; -1 when it is not a series date. */
export function seriesIndex(item: Pick<AgendaDatedItem, 'start' | 'repeat'>, date: string): number {
  let i = 0;
  for (const d of seriesDates(item)) {
    if (d >= date) return d === date ? i : -1;
    i += 1;
  }
  return -1;
}

/** The original wall times of the occurrence on `date`, before any override. */
export function baseWalls(item: SeriesShape, date: string): { start: string; end?: string } {
  const start = item.allDay ? date : `${date}T${timePart(item.start)}`;
  if (!item.end) return { start };
  const endDate = addDays(date, dayNumber(datePart(item.end)) - dayNumber(datePart(item.start)));
  return { start, end: item.allDay ? endDate : `${endDate}T${timePart(item.end)}` };
}

interface Timing { startAt: number; endAt?: number; anchorAt: number; dueAt: number }

function allDayTiming(start: string, end: string | undefined, tz: string): Timing {
  const startAt = wallToEpoch(start, tz);
  const endAt = wallToEpoch(addDays(end ?? start, 1), tz);
  return { startAt, endAt, anchorAt: wallToEpoch(`${start}${ALL_DAY_ANCHOR}`, tz), dueAt: endAt };
}

/** Instants of an occurrence's wall times. */
export function timingOf(item: Pick<AgendaDatedItem, 'allDay' | 'timezone'>, start: string, end?: string): Timing {
  if (item.allDay) return allDayTiming(datePart(start), end && datePart(end), item.timezone);
  const startAt = wallToEpoch(start, item.timezone);
  const endAt = end ? wallToEpoch(end, item.timezone) : undefined;
  return { startAt, endAt, anchorAt: startAt, dueAt: startAt };
}

/** An override that moves the start but names no end keeps the occurrence's length. */
function overriddenEnd(item: SeriesShape, base: { start: string; end?: string }, start: string): string | undefined {
  if (!base.end || start === base.start) return base.end;
  const length = timingOf(item, base.start, base.end);
  const moved = timingOf(item, start).startAt + (length.endAt! - length.startAt);
  return item.allDay
    ? addDays(datePart(start), dayNumber(datePart(base.end)) - dayNumber(datePart(base.start)))
    : formatWall(epochToWall(moved, item.timezone));
}

/** The occurrence on an original date, with its override applied. */
export function occurrenceOn(item: SeriesShape, date: string): Occurrence {
  const base = baseWalls(item, date);
  const o = item.overrides?.[date];
  const start = o?.start ?? base.start;
  const end = o?.end ?? overriddenEnd(item, base, start);
  const status = item.repeat ? (o?.status ?? 'open') : item.status;
  return {
    date, start, ...(end ? { end } : {}), ...timingOf(item, start, end),
    title: o?.title ?? item.title,
    ...((o?.location ?? item.location) ? { location: o?.location ?? item.location } : {}),
    ...((o?.notes ?? item.notes) ? { notes: o?.notes ?? item.notes } : {}),
    status, overridden: Boolean(o),
  };
}

function overlaps(o: Occurrence, from: number, to: number): boolean {
  return o.startAt < to && (o.startAt >= from || (o.endAt !== undefined && o.endAt > from));
}

/** How many days before the window an occurrence may start and still reach into it. */
function spanDays(item: SeriesShape): number {
  if (!item.end) return 2;
  return dayNumber(datePart(item.end)) - dayNumber(datePart(item.start)) + 2;
}

/** Overrides that moved an occurrence whose original date lies outside the scanned range. */
function movedIn(item: SeriesShape, seen: Set<string>, from: number, to: number): Occurrence[] {
  const out: Occurrence[] = [];
  for (const [date, o] of Object.entries(item.overrides ?? {})) {
    if (!o.start || seen.has(date) || item.exdates?.includes(date) || !isSeriesDate(item, date)) continue;
    const occ = occurrenceOn(item, date);
    if (overlaps(occ, from, to)) out.push(occ);
  }
  return out;
}

/**
 * Occurrences overlapping [from, to), sorted by start, at most `limit`. Dates are walked cheaply as
 * civil dates; only those near the window become instants.
 */
export function expand(item: SeriesShape, from: number, to: number, limit = MAX_OCCURRENCES): Occurrence[] {
  const firstDay = dayNumber(epochDate(from, item.timezone)) - spanDays(item);
  const lastDay = dayNumber(epochDate(to, item.timezone)) + 1;
  const exdates = new Set(item.exdates ?? []);
  const seen = new Set<string>();
  const out: Occurrence[] = [];
  for (const date of seriesDates(item)) {
    const day = dayNumber(date);
    if (day > lastDay || out.length >= limit) break;
    seen.add(date);
    if (exdates.has(date) || (day < firstDay && !item.overrides?.[date])) continue;
    const occ = occurrenceOn(item, date);
    if (overlaps(occ, from, to)) out.push(occ);
  }
  out.push(...movedIn(item, seen, from, to));
  return out.sort((a, b) => a.startAt - b.startAt).slice(0, limit);
}

function epochDate(ms: number, tz: string): string {
  const clamped = Math.max(-8.64e15, Math.min(8.64e15, ms));
  return formatWall({ ...epochToWall(clamped, tz), dateOnly: true });
}

/** The last original date of a terminating series; null when it repeats forever. */
export function lastSeriesDate(item: Pick<AgendaDatedItem, 'start' | 'repeat'>): string | null {
  if (item.repeat && !item.repeat.until && !item.repeat.count) return null;
  let last: string | null = null;
  for (const d of seriesDates(item)) last = d;
  return last;
}

