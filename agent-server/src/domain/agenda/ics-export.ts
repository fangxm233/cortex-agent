// Agenda items → one VCALENDAR. Zones are named by IANA TZID without VTIMEZONE blocks (Google,
// Apple and Thunderbird resolve them); fixed-offset zones on single items go out as UTC instants.
// Events and dated tasks are VEVENTs, so every calendar shows them; an undated task is a VTODO with
// no DTSTART or DUE.

import type { AgendaDatedItem, AgendaItem, AgendaUndatedTask } from '@core/types/agenda.js';
import { isDated } from './agenda-validate.js';
import { escapeText, propLine } from './ics-text.js';
import { isFixedOffsetZone } from './ics-zones.js';
import { baseWalls, occurrenceOn } from './recurrence.js';
import { addDays, datePart, wallToEpoch } from './zoned-time.js';

const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** All-day reminders count back from 09:00, while an ICS alarm counts from 00:00. */
const ALL_DAY_ANCHOR_MIN = 9 * 60;

export function exportUid(item: Pick<AgendaItem, 'id' | 'icsUid'>): string {
  return item.icsUid ?? `${item.id}@cortex`;
}

export function utcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

const compactDate = (date: string) => date.replace(/-/g, '');
const compactLocal = (wall: string) => `${compactDate(datePart(wall))}T${wall.slice(11, 13)}${wall.slice(14, 16)}00`;

/** One DTSTART/DTEND-style property for a wall time of `item`. */
function timeProp(name: string, item: AgendaDatedItem, wall: string): string {
  if (item.allDay) return propLine(name, compactDate(datePart(wall)), { VALUE: 'DATE' });
  if (useUtc(item)) return propLine(name, utcStamp(wallToEpoch(wall, item.timezone)));
  return propLine(name, compactLocal(wall), { TZID: item.timezone });
}

function useUtc(item: AgendaDatedItem): boolean {
  return item.timezone === 'UTC' || item.timezone === 'Etc/UTC' || (!item.repeat && isFixedOffsetZone(item.timezone));
}

/** DTSTART/DTEND lines: all-day DTEND is the exclusive next day; a task, or an event without an end,
 *  ends where it starts. */
function timeLines(item: AgendaDatedItem, start: string, end: string | undefined): string[] {
  const lines = [timeProp('DTSTART', item, start)];
  if (item.allDay) lines.push(timeProp('DTEND', item, addDays(datePart(end ?? start), 1)));
  else lines.push(timeProp('DTEND', item, end ?? start));
  return lines;
}

function untilValue(item: AgendaDatedItem, until: string): string {
  if (item.allDay) return compactDate(until);
  return utcStamp(wallToEpoch(`${until}T23:59`, item.timezone) + 59_000);
}

function rruleLine(item: AgendaDatedItem): string | null {
  const r = item.repeat;
  if (!r) return null;
  const parts = [`FREQ=${r.freq.toUpperCase()}`];
  if (r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.freq === 'weekly' && r.weekdays?.length) parts.push(`BYDAY=${r.weekdays.map((d) => WEEKDAY_CODES[d]).join(',')}`);
  if (r.until) parts.push(`UNTIL=${untilValue(item, r.until)}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  return propLine('RRULE', parts.join(';'));
}

/** "-PT15M", "-P1DT2H", "PT0S", "PT9H". */
export function durationValue(minutes: number): string {
  if (minutes === 0) return 'PT0S';
  const sign = minutes < 0 ? '-' : '';
  let rest = Math.abs(minutes);
  const days = Math.floor(rest / 1440);
  rest %= 1440;
  const time = `${rest >= 60 ? `${Math.floor(rest / 60)}H` : ''}${rest % 60 ? `${rest % 60}M` : ''}`;
  return `${sign}P${days ? `${days}D` : ''}${time ? `T${time}` : ''}`;
}

function alarmLines(item: AgendaDatedItem): string[] {
  return item.reminders.flatMap((minutes) => [
    'BEGIN:VALARM', 'ACTION:DISPLAY', propLine('DESCRIPTION', escapeText(item.title)),
    propLine('TRIGGER', durationValue(item.allDay ? ALL_DAY_ANCHOR_MIN - minutes : -minutes)),
    'END:VALARM',
  ]);
}

function textLines(fields: { title: string; location?: string; notes?: string }): string[] {
  return [
    propLine('SUMMARY', escapeText(fields.title)),
    ...(fields.location ? [propLine('LOCATION', escapeText(fields.location))] : []),
    ...(fields.notes ? [propLine('DESCRIPTION', escapeText(fields.notes))] : []),
  ];
}

function projectLines(item: AgendaItem): string[] {
  return item.projectId ? [propLine('CATEGORIES', escapeText(item.projectId)), propLine('X-CORTEX-PROJECT', escapeText(item.projectId))] : [];
}

function cortexLines(item: AgendaDatedItem, done: boolean): string[] {
  return [
    // A zone written as UTC instants comes back as itself on a Cortex re-import.
    ...(useUtc(item) && !item.allDay && item.timezone !== 'UTC' ? [`X-CORTEX-TZID:${item.timezone}`] : []),
    ...projectLines(item),
    `X-CORTEX-KIND:${item.kind}`,
    ...(done ? ['X-CORTEX-STATUS:done'] : []),
  ];
}

function undatedTodo(item: AgendaUndatedTask, stamp: string): string[] {
  const done = item.status === 'done';
  return [
    'BEGIN:VTODO', propLine('UID', exportUid(item)), `DTSTAMP:${stamp}`,
    ...textLines(item), ...projectLines(item), 'X-CORTEX-KIND:task',
    ...(done ? ['STATUS:COMPLETED', `COMPLETED:${utcStamp(item.completedAt ?? item.updatedAt)}`] : []),
    'END:VTODO',
  ];
}

function masterEvent(item: AgendaDatedItem, stamp: string): string[] {
  const exdates = (item.exdates ?? []).map((date) => timeProp('EXDATE', item, baseWalls(item, date).start));
  const rrule = rruleLine(item);
  return [
    'BEGIN:VEVENT', propLine('UID', exportUid(item)), `DTSTAMP:${stamp}`,
    ...textLines(item), ...timeLines(item, item.start, item.end),
    ...(rrule ? [rrule] : []), ...exdates,
    ...cortexLines(item, !item.repeat && item.status === 'done'),
    ...alarmLines(item), 'END:VEVENT',
  ];
}

function overrideEvent(item: AgendaDatedItem, date: string, stamp: string): string[] {
  const occ = occurrenceOn(item, date);
  return [
    'BEGIN:VEVENT', propLine('UID', exportUid(item)), `DTSTAMP:${stamp}`,
    timeProp('RECURRENCE-ID', item, baseWalls(item, date).start),
    ...textLines(occ), ...timeLines(item, occ.start, occ.end),
    ...cortexLines(item, occ.status === 'done'),
    'END:VEVENT',
  ];
}

export function serializeIcs(items: AgendaItem[], now: number): string {
  const stamp = utcStamp(now);
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cortex//Agenda//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Cortex Agenda',
  ];
  for (const item of items) {
    if (!isDated(item)) {
      lines.push(...undatedTodo(item, stamp));
      continue;
    }
    lines.push(...masterEvent(item, stamp));
    if (!item.repeat) continue;
    for (const date of Object.keys(item.overrides ?? {})) lines.push(...overrideEvent(item, date, stamp));
  }
  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}
