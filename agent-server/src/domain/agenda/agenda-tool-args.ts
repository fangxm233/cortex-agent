// Lenient parsing of what an agent writes in agenda tool calls: "2026-12-20 14:00", ISO instants
// with Z or an offset, "1d"/"2h"/"15m" reminder offsets, weekday names.

import { invalid } from './agenda-validate.js';
import { epochToWall, formatWall, parseWall, wallToEpoch } from './zoned-time.js';

const DAY_MS = 86_400_000;
const LOOSE_RE = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A wall string 'YYYY-MM-DD[THH:mm]' in `timeZone` from loose input: a space instead of `T` and
 * seconds are accepted, and an instant with Z or an offset is converted to the zone's wall clock.
 * Returns null when it is none of those.
 */
export function coerceWall(value: string, timeZone: string): string | null {
  const text = value.trim();
  if (INSTANT_RE.test(text)) {
    const ms = Date.parse(text.replace(' ', 'T'));
    return Number.isNaN(ms) ? null : formatWall(epochToWall(ms, timeZone));
  }
  const m = LOOSE_RE.exec(text);
  if (!m) return null;
  const wall = m[2] === undefined ? m[1] : `${m[1]}T${m[2]}:${m[3]}`;
  return parseWall(wall) ? wall : null;
}

/** A range bound: a bare date reads as the start of that day, or the end of it for `to`. */
export function rangeBound(value: string, timeZone: string, edge: 'from' | 'to'): number {
  const wall = coerceWall(value, timeZone);
  if (!wall) throw invalid('agenda.err.start', { value });
  const at = wallToEpoch(wall, timeZone);
  return wall.length === 10 && edge === 'to' ? at + DAY_MS : at;
}

const UNIT_MINUTES: Record<string, number> = { w: 10080, d: 1440, h: 60, m: 1 };

/** "1d", "2h", "15m", "0m", "1h30m", "1w" (or a bare number of minutes) → minutes. */
export function parseOffset(value: string | number): number {
  if (typeof value === 'number') return value;
  const text = value.trim().toLowerCase();
  if (/^\d+$/.test(text)) return Number(text);
  const parts = [...text.matchAll(/(\d+)\s*([wdhm])/g)];
  if (!parts.length || parts.map((p) => p[0]).join('').replace(/\s/g, '') !== text.replace(/\s/g, '')) {
    throw invalid('agenda.err.reminders');
  }
  return parts.reduce((sum, p) => sum + Number(p[1]) * UNIT_MINUTES[p[2]], 0);
}

const WEEKDAY_NAMES = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

/** 0-6 or a weekday name ("mon", "Wednesday", "TH"). */
export function parseWeekday(value: string | number): number {
  if (typeof value === 'number') return value;
  const index = WEEKDAY_NAMES.indexOf(value.trim().toLowerCase().slice(0, 2));
  if (index < 0) throw invalid('agenda.err.repeat', { reason: `unknown weekday "${value}"` });
  return index;
}

/** "ag_xxx@2026-12-20" splits into item id and occurrence. */
export function splitOccurrenceId(id: string, occurrence?: string): { id: string; occurrence?: string } {
  const at = id.indexOf('@');
  if (at < 0) return { id, ...(occurrence ? { occurrence } : {}) };
  return { id: id.slice(0, at), occurrence: occurrence ?? id.slice(at + 1) };
}
