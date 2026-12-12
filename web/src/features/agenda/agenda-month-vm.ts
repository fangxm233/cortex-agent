import type { GridDay } from '@/lib/month-grid';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { occurrenceDays, occurrenceKey } from './agenda-vm';

// The month grid's cells. All-day and multi-day events are bars: each week gives them lanes (longest
// and earliest first), so a bar keeps its row from day to day and reads as one joined strip. The
// rest are one-line chips under the bars. A cell shows `lines` rows at most; when more would fit,
// the last row becomes "N more", which opens the whole day.

export const MONTH_CELL_LINES = 3;

/** One day's piece of a bar. */
export interface BarSegment {
  o: AgendaOccurrenceInfo;
  /** The item begins (rounded left end) or ends (rounded right end) on this day. */
  starts: boolean;
  ends: boolean;
  /** The first day of the bar in this week: where its title shows. */
  titled: boolean;
}

export interface MonthCell {
  day: GridDay;
  /** Bar rows, aligned across the week; null keeps a lane open for a bar on other days. */
  lanes: (BarSegment | null)[];
  chips: AgendaOccurrenceInfo[];
  /** Items of the day not shown (the "N more" row). */
  hidden: number;
  /** Everything on the day, for the "N more" popover. */
  all: AgendaOccurrenceInfo[];
}

/** An event drawn as a bar: all day, or running over more than one day. */
export function isBar(o: AgendaOccurrenceInfo, timeZone: string): boolean {
  return o.kind === 'event' && (o.allDay || occurrenceDays(o, timeZone).length > 1);
}

interface WeekBar {
  o: AgendaOccurrenceInfo;
  first: number;
  last: number;
}

function weekBars(week: GridDay[], byDay: Map<string, AgendaOccurrenceInfo[]>, timeZone: string): WeekBar[] {
  const bars = new Map<string, WeekBar>();
  week.forEach((day, i) => {
    for (const o of byDay.get(day.date) ?? []) {
      if (!isBar(o, timeZone)) continue;
      const key = occurrenceKey(o);
      const known = bars.get(key);
      bars.set(key, known ? { ...known, last: i } : { o, first: i, last: i });
    }
  });
  return [...bars.values()].sort((a, b) => a.first - b.first || (b.last - b.first) - (a.last - a.first) || a.o.startAt - b.o.startAt);
}

/** Lane per bar: the first lane free over all its days. */
function assignLanes(bars: WeekBar[]): (WeekBar | null)[][] {
  const lanes: (WeekBar | null)[][] = [];
  for (const bar of bars) {
    let lane = lanes.find((row) => row.slice(bar.first, bar.last + 1).every((slot) => slot === null));
    if (!lane) { lane = Array<WeekBar | null>(7).fill(null); lanes.push(lane); }
    lane.fill(bar, bar.first, bar.last + 1);
  }
  return lanes;
}

function segment(bar: WeekBar, i: number, day: GridDay, timeZone: string): BarSegment {
  const days = occurrenceDays(bar.o, timeZone);
  return { o: bar.o, starts: days[0] === day.date, ends: days.at(-1) === day.date, titled: i === bar.first };
}

/** This day's lanes, with the empty lanes after its last bar dropped (nothing below needs them). */
function dayLanes(lanes: (WeekBar | null)[][], i: number, day: GridDay, timeZone: string): (BarSegment | null)[] {
  const row = lanes.map((lane) => (lane[i] ? segment(lane[i] as WeekBar, i, day, timeZone) : null));
  while (row.length && row.at(-1) === null) row.pop();
  return row;
}

function fitCell(day: GridDay, lanes: (BarSegment | null)[], chips: AgendaOccurrenceInfo[], all: AgendaOccurrenceInfo[], lines: number): MonthCell {
  if (lanes.length + chips.length <= lines) return { day, lanes, chips, hidden: 0, all };
  const room = lines - 1;
  const shownLanes = lanes.slice(0, room);
  const shownChips = chips.slice(0, Math.max(0, room - shownLanes.length));
  const shown = shownLanes.filter(Boolean).length + shownChips.length;
  return { day, lanes: shownLanes, chips: shownChips, hidden: all.length - shown, all };
}

export function monthCells(grid: GridDay[], byDay: Map<string, AgendaOccurrenceInfo[]>, timeZone: string, lines = MONTH_CELL_LINES): MonthCell[] {
  const cells: MonthCell[] = [];
  for (let w = 0; w < grid.length; w += 7) {
    const week = grid.slice(w, w + 7);
    const lanes = assignLanes(weekBars(week, byDay, timeZone));
    week.forEach((day, i) => {
      const all = byDay.get(day.date) ?? [];
      const chips = all.filter((o) => !isBar(o, timeZone));
      cells.push(fitCell(day, dayLanes(lanes, i, day, timeZone), chips, all, lines));
    });
  }
  return cells;
}
