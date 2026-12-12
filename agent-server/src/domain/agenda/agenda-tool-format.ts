// Compact views of agenda data for an agent: every time in the item's zone and in UTC, plus how far
// from now, so the model never has to do zone arithmetic itself. Undated tasks have no time and get
// their own section.

import { formatDuration } from '@core/format-duration.js';
import type { AgendaItem, AgendaListResult, AgendaOccurrenceInfo } from '@core/types/agenda.js';
import { repeatText, wallLabel } from './agenda-text.js';
import { isDated } from './agenda-validate.js';
import { expand } from './recurrence.js';
import { epochToWall, formatWall } from './zoned-time.js';

const YEAR_MS = 366 * 86_400_000;
const MAX_UNDATED = 100;
const NOTES_EXCERPT = 200;

export function utcIso(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

export function relative(ms: number, now: number): string {
  const delta = ms - now;
  if (Math.abs(delta) < 60_000) return 'now';
  return delta > 0 ? `in ${formatDuration(delta)}` : `${formatDuration(-delta)} ago`;
}

function local(o: Pick<AgendaOccurrenceInfo, 'start' | 'end' | 'allDay' | 'timezone'>): string {
  const span = o.end && o.end !== o.start ? ` – ${o.end.replace('T', ' ')}` : '';
  return `${wallLabel(o.start, o.timezone)}${span}${o.allDay ? ' (all day)' : ''}`;
}

export function occurrenceView(o: AgendaOccurrenceInfo, now: number, rules: Map<string, string>): Record<string, unknown> {
  return {
    id: `${o.itemId}@${o.occurrence}`, kind: o.kind, title: o.title, local: local(o), timezone: o.timezone,
    utc: utcIso(o.startAt), when: relative(o.startAt, now), status: o.status,
    ...(o.overdue ? { overdue: true } : {}),
    ...(rules.has(o.itemId) ? { repeat: rules.get(o.itemId) } : {}),
    ...(o.location ? { location: o.location } : {}),
    ...(o.projectId ? { project: o.projectId } : {}),
  };
}

export function nowLabel(now: number, timeZone: string): string {
  return `${formatWall(epochToWall(now, timeZone)).replace('T', ' ')} ${timeZone} (${utcIso(now)})`;
}

export function listView(result: AgendaListResult, now: number, timeZone: string): Record<string, unknown> {
  const rules = new Map(result.items.filter((i) => i.repeatText).map((i) => [i.id, i.repeatText!]));
  return {
    now: nowLabel(now, timeZone),
    occurrences: result.occurrences.map((o) => occurrenceView(o, now, rules)),
    ...(result.overdue.length ? { overdue: result.overdue.map((o) => occurrenceView(o, now, rules)) } : {}),
  };
}

type UndatedLike = Pick<AgendaItem, 'id' | 'title' | 'status' | 'createdAt' | 'completedAt' | 'projectId' | 'location' | 'notes'>;

function excerpt(notes: string): string {
  const flat = notes.replace(/\s+/g, ' ').trim();
  return flat.length > NOTES_EXCERPT ? `${flat.slice(0, NOTES_EXCERPT)}…` : flat;
}

export function undatedView(m: UndatedLike, now: number): Record<string, unknown> {
  return {
    id: m.id, title: m.title, status: m.status, created: relative(m.createdAt, now),
    ...(m.completedAt ? { done: relative(m.completedAt, now) } : {}),
    ...(m.projectId ? { project: m.projectId } : {}),
    ...(m.location ? { location: m.location } : {}),
    ...(m.notes ? { notes: excerpt(m.notes) } : {}),
  };
}

/** The undated-task section of a list, at most MAX_UNDATED with a count of the rest. */
export function undatedTasksView(tasks: UndatedLike[], now: number): Record<string, unknown> {
  const shown = tasks.slice(0, MAX_UNDATED);
  return {
    undated_tasks: shown.map((m) => undatedView(m, now)),
    ...(tasks.length > shown.length ? { undated_tasks_more: tasks.length - shown.length } : {}),
  };
}

/** One item after a write: its settings and the next occurrence from now (an undated task has none). */
export function itemView(item: AgendaItem, now: number): Record<string, unknown> {
  if (!isDated(item)) return { kind: item.kind, ...undatedView(item, now), due: 'none' };
  const next = expand(item, now, now + YEAR_MS, 1)[0];
  return {
    id: item.id, kind: item.kind, title: item.title, start: item.start, ...(item.end ? { end: item.end } : {}),
    timezone: item.timezone, all_day: item.allDay, reminders_min: item.reminders, status: item.status,
    ...(item.repeat ? { repeat: repeatText(item.repeat, item.start) } : {}),
    ...(item.projectId ? { project: item.projectId } : {}),
    ...(item.location ? { location: item.location } : {}),
    ...(item.wake ? { wakes_session: item.wake.sessionId } : {}),
    ...(next ? { next: { occurrence: `${item.id}@${next.date}`, local: wallLabel(next.start, item.timezone), utc: utcIso(next.startAt), when: relative(next.startAt, now) } } : {}),
  };
}
