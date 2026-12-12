import { describe, expect, it } from 'vitest';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { monthCells } from './agenda-month-vm';
import { groupByDay, monthGrid } from './agenda-vm';

const DENVER = 'America/Denver';
const at = (iso: string) => Date.parse(iso);

function occ(itemId: string, over: Partial<AgendaOccurrenceInfo> & { startAt: number }): AgendaOccurrenceInfo {
  return {
    itemId, occurrence: '2026-12-14', kind: 'event', title: itemId, allDay: false, timezone: DENVER,
    start: '2026-12-14T10:00', status: 'open', repeating: false, overdue: false, ...over,
  };
}

/** All day from `first` to `last`, both inclusive (the wall end is the last date; `endAt` the midnight after). */
function allDay(itemId: string, first: string, last: string): AgendaOccurrenceInfo {
  const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return occ(itemId, { allDay: true, start: first, end: last, occurrence: first, startAt: at(`${first}T07:00:00Z`), endAt: at(`${next}T07:00:00Z`) });
}

// December 2026, weeks from Monday: Nov 30 – Dec 6, Dec 7 – 13, …, Dec 28 – Jan 3.
const grid = monthGrid({ year: 2026, month: 12 }, 1, '2026-12-12');
function layout(list: AgendaOccurrenceInfo[], lines?: number) {
  const cells = monthCells(grid, groupByDay(list, DENVER), DENVER, lines);
  return new Map(cells.map((cell) => [cell.day.date, cell]));
}
const lanes = (cell: ReturnType<typeof layout> extends Map<string, infer C> ? C : never) =>
  cell.lanes.map((seg) => (seg ? `${seg.o.itemId}${seg.starts ? '<' : ''}${seg.ends ? '>' : ''}${seg.titled ? '*' : ''}` : '-'));

describe('month cells', () => {
  it('draws all-day and multi-day events as bars that keep their lane through the week', () => {
    const trip = allDay('trip', '2026-12-28', '2026-12-30');
    const party = allDay('party', '2026-12-29', '2026-12-29');
    const cells = layout([party, trip]);
    expect(lanes(cells.get('2026-12-28')!)).toEqual(['trip<*']);
    expect(lanes(cells.get('2026-12-29')!)).toEqual(['trip', 'party<>*']);
    expect(lanes(cells.get('2026-12-30')!)).toEqual(['trip>']);
    expect(lanes(cells.get('2026-12-31')!)).toEqual([]);
  });

  it('keeps a lane open under a bar from an earlier day so a later bar stays in its row', () => {
    const long = allDay('long', '2026-12-14', '2026-12-16');
    const short = allDay('short', '2026-12-15', '2026-12-17');
    const cells = layout([long, short]);
    expect(lanes(cells.get('2026-12-16')!)).toEqual(['long>', 'short']);
    expect(lanes(cells.get('2026-12-17')!)).toEqual(['-', 'short>']);
  });

  it('titles a bar again where it wraps into a new week, without rounding its start', () => {
    const conf = allDay('conf', '2026-12-12', '2026-12-15');
    const cells = layout([conf]);
    expect(lanes(cells.get('2026-12-12')!)).toEqual(['conf<*']);
    expect(lanes(cells.get('2026-12-14')!)).toEqual(['conf*']);
    expect(lanes(cells.get('2026-12-15')!)).toEqual(['conf>']);
  });

  it('lists timed events and tasks as chips under the bars, and a full day ends in "N more"', () => {
    const bar = allDay('bar', '2026-12-31', '2026-12-31');
    const chips = ['a', 'b', 'c'].map((id, i) => occ(id, { occurrence: '2026-12-31', startAt: at(`2026-12-31T1${i}:00:00Z`) }));
    const task = occ('due', { kind: 'task', occurrence: '2026-12-31', startAt: at('2026-12-31T20:00:00Z') });
    const full = layout([bar, ...chips, task]).get('2026-12-31')!;
    expect(lanes(full)).toEqual(['bar<>*']);
    expect(full.chips.map((o) => o.itemId)).toEqual(['a']);
    expect(full.hidden).toBe(3);
    expect(full.all).toHaveLength(5);
    const fits = layout([bar, chips[0], chips[1]]).get('2026-12-31')!;
    expect([fits.chips.length, fits.hidden]).toEqual([2, 0]);
  });

  it('draws a timed event over two days as a bar too', () => {
    const night = occ('night', { occurrence: '2026-12-21', start: '2026-12-21T22:00', startAt: at('2026-12-22T05:00:00Z'), endAt: at('2026-12-22T16:00:00Z') });
    const cells = layout([night]);
    expect(lanes(cells.get('2026-12-21')!)).toEqual(['night<*']);
    expect(lanes(cells.get('2026-12-22')!)).toEqual(['night>']);
  });
});
