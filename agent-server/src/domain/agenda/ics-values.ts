// Reading ICS values into agenda terms: date-times in their zones, durations, the supported RRULE
// subset, and VALARM triggers as reminder minutes.

import type { AgendaRepeat } from '@core/types/agenda.js';
import { prop, type IcsComponent, type IcsProp } from './ics-text.js';
import { resolveTzid } from './ics-zones.js';
import { datePart, epochToWall, formatWall, wallToEpoch } from './zoned-time.js';

export interface IcsTime {
  /** Wall clock in `timeZone`: 'YYYY-MM-DD' for a DATE value, else 'YYYY-MM-DDTHH:mm'. */
  wall: string;
  timeZone: string;
  allDay: boolean;
  epoch: number;
  /** A TZID that could not be resolved (the default zone was used). */
  unknownTzid?: string;
}

const DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z?)$/i;
const DURATION_RE = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i;
const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const ALL_DAY_ANCHOR_MIN = 9 * 60;
const MAX_REMINDER = 86_400;

function zoneOf(p: IcsProp, defaultTz: string): { timeZone: string; unknownTzid?: string } {
  if (!p.params.TZID) return { timeZone: defaultTz };
  const resolved = resolveTzid(p.params.TZID);
  return resolved ? { timeZone: resolved } : { timeZone: defaultTz, unknownTzid: p.params.TZID };
}

/** One DATE or DATE-TIME value; UTC and floating times read in the default zone. */
export function readTimeValue(value: string, p: IcsProp, defaultTz: string): IcsTime | null {
  const v = value.trim();
  const d = DATE_RE.exec(v);
  const zone = zoneOf(p, defaultTz);
  if (d) {
    const wall = `${d[1]}-${d[2]}-${d[3]}`;
    return { wall, ...zone, allDay: true, epoch: wallToEpoch(wall, zone.timeZone) };
  }
  const m = DATE_TIME_RE.exec(v);
  if (!m) return null;
  if (m[7]) {
    const epoch = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
    return { wall: formatWall(epochToWall(epoch, defaultTz)), timeZone: defaultTz, allDay: false, epoch };
  }
  const wall = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
  return { wall, ...zone, allDay: false, epoch: wallToEpoch(wall, zone.timeZone) };
}

export function readTime(c: IcsComponent, name: string, defaultTz: string): IcsTime | null {
  const p = prop(c, name);
  return p ? readTimeValue(p.value.split(',')[0], p, defaultTz) : null;
}

/** Every value of every property with this name (EXDATE may repeat and hold lists). */
export function readTimes(c: IcsComponent, name: string, defaultTz: string): IcsTime[] {
  return c.props.filter((p) => p.name === name)
    .flatMap((p) => p.value.split(',').map((v) => readTimeValue(v, p, defaultTz)))
    .filter((t): t is IcsTime => t !== null);
}

/** A time in an item's own zone and form. */
export function wallIn(t: IcsTime, timeZone: string, allDay: boolean): string {
  if (allDay) return t.allDay ? t.wall : datePart(formatWall(epochToWall(t.epoch, timeZone)));
  return t.allDay ? `${t.wall}T00:00` : formatWall(epochToWall(t.epoch, timeZone));
}

/** Signed minutes of an ICS duration; null when malformed. */
export function durationMinutes(value: string): number | null {
  const m = DURATION_RE.exec(value.trim());
  if (!m || value.trim().length <= 2) return null;
  const [w, d, h, min, s] = [m[2], m[3], m[4], m[5], m[6]].map((x) => Number(x ?? 0));
  const total = w * 10080 + d * 1440 + h * 60 + min + Math.round(s / 60);
  return m[1] === '-' ? -total : total;
}

export interface RruleResult {
  repeat?: AgendaRepeat;
  /** Set when the rule falls outside the supported subset. */
  unsupported?: string;
}

const SUPPORTED_KEYS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'UNTIL', 'COUNT', 'WKST']);
const FREQS: Record<string, AgendaRepeat['freq']> = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' };

/** UNTIL as a date in the item zone (a UTC instant is converted, a floating time read there). */
function untilDate(value: string, timeZone: string): string | null {
  const t = readTimeValue(value, { name: 'UNTIL', params: {}, value }, timeZone);
  if (!t) return null;
  return t.allDay ? t.wall : datePart(formatWall(epochToWall(t.epoch, timeZone)));
}

function weekdays(byday: string): number[] | null {
  const days = byday.split(',').map((code) => WEEKDAY_CODES.indexOf(code.trim().toUpperCase()));
  return days.every((d) => d >= 0) ? days : null;
}

/** The supported RRULE subset; anything else reports itself as unsupported. */
export function readRrule(value: string, timeZone: string): RruleResult {
  const parts = Object.fromEntries(value.split(';').filter(Boolean).map((kv) => {
    const [k, ...v] = kv.split('=');
    return [k.toUpperCase(), v.join('=')];
  }));
  const extra = Object.keys(parts).filter((k) => !SUPPORTED_KEYS.has(k));
  const freq = FREQS[String(parts.FREQ).toUpperCase()];
  if (extra.length || !freq) return { unsupported: extra.length ? extra.join(',') : `FREQ=${parts.FREQ}` };
  const days = parts.BYDAY ? weekdays(parts.BYDAY) : undefined;
  if (parts.BYDAY && (freq !== 'weekly' || !days)) return { unsupported: `BYDAY=${parts.BYDAY}` };
  const until = parts.UNTIL ? untilDate(parts.UNTIL, timeZone) : undefined;
  return { repeat: {
    freq, interval: Math.max(1, Number(parts.INTERVAL) || 1),
    ...(days ? { weekdays: days } : {}),
    ...(until ? { until } : {}),
    ...(parts.COUNT && !until ? { count: Number(parts.COUNT) } : {}),
  } };
}

export interface AlarmResult {
  /** Null when the component has no VALARM at all. */
  reminders: number[] | null;
  ignored: number;
}

function alarmMinutes(alarm: IcsComponent, anchor: number, allDay: boolean, timeZone: string): number | null {
  const trigger = prop(alarm, 'TRIGGER');
  if (!trigger) return null;
  if (trigger.params.VALUE === 'DATE-TIME' || DATE_TIME_RE.test(trigger.value.trim())) {
    const at = readTimeValue(trigger.value, trigger, timeZone);
    return at ? Math.round((anchor - at.epoch) / 60_000) : null;
  }
  if (trigger.params.RELATED === 'END') return null;
  const d = durationMinutes(trigger.value);
  if (d === null) return null;
  return allDay ? ALL_DAY_ANCHOR_MIN - d : -d;
}

/** VALARM triggers → minutes before the agenda anchor (09:00 for an all-day item). */
export function readAlarms(c: IcsComponent, anchor: number, allDay: boolean, timeZone: string): AlarmResult {
  const alarms = c.children.filter((child) => child.name === 'VALARM');
  if (!alarms.length) return { reminders: null, ignored: 0 };
  const minutes = alarms.map((a) => alarmMinutes(a, anchor, allDay, timeZone));
  const kept = minutes.filter((m): m is number => m !== null && m >= 0 && m <= MAX_REMINDER);
  return { reminders: [...new Set(kept)].sort((a, b) => b - a).slice(0, 8), ignored: minutes.length - kept.length };
}
