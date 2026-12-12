import { addDays, dateKey, parseDateKey, weekdayOf, zonedParts } from './zoned-time';

// The calendar month as a grid of whole weeks: shared by the agenda's month view and the
// mini-calendar date picker. Pure date math on 'YYYY-MM-DD' keys, no zone beyond `monthOf`.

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

/** The month of a `YYYY-MM-DD` or `YYYY-MM` key. */
export function monthOfKey(key: string): MonthCursor {
  return { year: Number(key.slice(0, 4)), month: Number(key.slice(5, 7)) };
}

export function monthStart(cursor: MonthCursor): string {
  return dateKey({ ...cursor, day: 1 });
}

export function monthEnd(cursor: MonthCursor): string {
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
    const parts = parseDateKey(date);
    return {
      date, day: parts?.day ?? 0, weekday: weekdayOf(date),
      inMonth: parts?.month === cursor.month, today: date === todayKey,
    };
  });
}
