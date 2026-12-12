// What clients read: items without reminder bookkeeping, occurrences expanded over a range, and the
// task list, the only place an undated task appears.

import type {
  AgendaDatedItem, AgendaItem, AgendaItemInfo, AgendaListQuery, AgendaListResult, AgendaOccurrenceInfo, AgendaTasksQuery,
} from '@core/types/agenda.js';
import { repeatText } from './agenda-text.js';
import { isDated } from './agenda-validate.js';
import { expand, type Occurrence } from './recurrence.js';

export const MAX_OVERDUE = 50;
const MAX_LISTED = 2000;
/** How far back a repeating task's missed occurrences still count as overdue. */
const OVERDUE_LOOKBACK_MS = 366 * 86_400_000;
/** How far ahead a repeating task's next due is looked for. */
const NEXT_DUE_HORIZON_MS = 2 * 366 * 86_400_000;

export function toItemInfo(item: AgendaItem): AgendaItemInfo {
  if (!isDated(item)) {
    const { reminderState: _state, ...task } = item;
    return { ...task, allDay: false, reminders: [] };
  }
  const { reminderState: _state, startAt: _s, endAt: _e, ...rest } = item;
  return { ...rest, ...(item.repeat ? { repeatText: repeatText(item.repeat, item.start) } : {}) };
}

export function toOccurrenceInfo(item: AgendaDatedItem, occ: Occurrence, now: number): AgendaOccurrenceInfo {
  return {
    itemId: item.id, occurrence: occ.date, kind: item.kind, title: occ.title, allDay: item.allDay,
    timezone: item.timezone,
    ...(occ.location ? { location: occ.location } : {}),
    ...(item.projectId ? { projectId: item.projectId } : {}),
    start: occ.start, ...(occ.end ? { end: occ.end } : {}),
    startAt: occ.startAt, ...(occ.endAt !== undefined ? { endAt: occ.endAt } : {}),
    status: occ.status, repeating: Boolean(item.repeat),
    overdue: isOverdue(item, occ, now),
  };
}

function isOverdue(item: AgendaDatedItem, occ: Occurrence, now: number): boolean {
  return item.kind === 'task' && occ.status === 'open' && occ.dueAt < now;
}

function matches(item: AgendaItem, q: Pick<AgendaListQuery, 'projectId' | 'kind' | 'query'>): boolean {
  if (q.projectId && item.projectId !== q.projectId) return false;
  if (q.kind && item.kind !== q.kind) return false;
  if (!q.query) return true;
  const needle = q.query.toLowerCase();
  return [item.title, item.location, item.notes].some((s) => s?.toLowerCase().includes(needle));
}

/** Open past-due occurrences of one task. A series counts only those since it was created. */
function overdueOccurrences(item: AgendaDatedItem, now: number): Occurrence[] {
  if (item.kind !== 'task') return [];
  const from = item.repeat ? Math.max(item.createdAt, now - OVERDUE_LOOKBACK_MS) : 0;
  return expand(item, from, now).filter((o) => o.status === 'open' && o.dueAt < now && (!item.repeat || o.dueAt >= item.createdAt));
}

export function overdueOf(items: AgendaItem[], now: number): AgendaOccurrenceInfo[] {
  return items
    .filter(isDated)
    .flatMap((item) => overdueOccurrences(item, now).map((o) => toOccurrenceInfo(item, o, now)))
    .sort((a, b) => b.startAt - a.startAt)
    .slice(0, MAX_OVERDUE);
}

export function listAgenda(all: AgendaItem[], q: AgendaListQuery, now: number): AgendaListResult {
  const items = all.filter(isDated).filter((item) => matches(item, q));
  const occurrences = items
    .flatMap((item) => expand(item, q.from, q.to).map((o) => toOccurrenceInfo(item, o, now)))
    .filter((o) => q.includeDone || o.status === 'open')
    .sort((a, b) => a.startAt - b.startAt)
    .slice(0, MAX_LISTED);
  const overdue = overdueOf(items, now);
  const referenced = new Set([...occurrences, ...overdue].map((o) => o.itemId));
  return { occurrences, items: items.filter((i) => referenced.has(i.id)).map(toItemInfo), overdue };
}

/** A repeating task's first occurrence not yet done: the oldest overdue one, else the next one. */
function nextDue(item: AgendaDatedItem, now: number): Occurrence | undefined {
  const overdue = overdueOccurrences(item, now);
  if (overdue.length) return overdue.reduce((a, b) => (b.startAt < a.startAt ? b : a));
  return expand(item, now, now + NEXT_DUE_HORIZON_MS, 50).find((o) => o.status === 'open' && o.dueAt >= now);
}

type TaskRow = { info: AgendaItemInfo; group: 'dated' | 'undated' | 'done'; key: number };

function taskRow(item: AgendaItem, now: number): TaskRow {
  const info = toItemInfo(item);
  const doneAt = item.completedAt ?? item.updatedAt;
  if (!isDated(item)) return { info, group: item.status === 'done' ? 'done' : 'undated', key: item.status === 'done' ? doneAt : item.createdAt };
  if (!item.repeat) return { info, group: item.status === 'done' ? 'done' : 'dated', key: item.status === 'done' ? doneAt : item.startAt };
  const next = nextDue(item, now);
  // A series with nothing left to do is finished, and lists with the done tasks.
  if (!next) return { info, group: 'done', key: item.updatedAt };
  return { info: { ...info, nextDue: { occurrence: next.date, startAt: next.startAt } }, group: 'dated', key: next.startAt };
}

/** Every task: open dated ones soonest due first, open undated ones newest first, then (with
 *  includeDone) done ones most recently done first. */
export function listTasks(all: AgendaItem[], q: AgendaTasksQuery, now: number): AgendaItemInfo[] {
  const rows = all.filter((item) => item.kind === 'task' && matches(item, q)).map((item) => taskRow(item, now));
  const pick = (group: TaskRow['group'], order: 1 | -1) =>
    rows.filter((r) => r.group === group).sort((a, b) => order * (a.key - b.key)).map((r) => r.info);
  return [...pick('dated', 1), ...pick('undated', -1), ...(q.includeDone ? pick('done', -1) : [])];
}
