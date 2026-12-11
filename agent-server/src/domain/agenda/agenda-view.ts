// What clients read: items without reminder bookkeeping, and occurrences expanded over a range.

import type {
  AgendaItem, AgendaItemInfo, AgendaListQuery, AgendaListResult, AgendaMemosQuery, AgendaOccurrenceInfo,
} from '@core/types/agenda.js';
import { repeatText } from './agenda-text.js';
import { expand, type Occurrence } from './recurrence.js';

export const MAX_OVERDUE = 50;
const MAX_LISTED = 2000;
/** How far back a repeating deadline's missed occurrences still count as overdue. */
const OVERDUE_LOOKBACK_MS = 366 * 86_400_000;

export function toItemInfo(item: AgendaItem): AgendaItemInfo {
  const { reminderState: _state, startAt: _s, endAt: _e, ...rest } = item;
  return { ...rest, ...(item.repeat ? { repeatText: repeatText(item.repeat, item.start) } : {}) };
}

export function toOccurrenceInfo(item: AgendaItem, occ: Occurrence, now: number): AgendaOccurrenceInfo {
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

function isOverdue(item: AgendaItem, occ: Occurrence, now: number): boolean {
  return item.kind === 'deadline' && occ.status === 'open' && occ.dueAt < now;
}

function matches(item: AgendaItem, q: Pick<AgendaListQuery, 'projectId' | 'kind' | 'query'>): boolean {
  if (q.projectId && item.projectId !== q.projectId) return false;
  if (q.kind && item.kind !== q.kind) return false;
  if (!q.query) return true;
  const needle = q.query.toLowerCase();
  return [item.title, item.location, item.notes].some((s) => s?.toLowerCase().includes(needle));
}

/** Open past-due occurrences of one deadline. A series counts only those since it was created. */
function overdueOccurrences(item: AgendaItem, now: number): Occurrence[] {
  if (item.kind !== 'deadline') return [];
  const from = item.repeat ? Math.max(item.createdAt, now - OVERDUE_LOOKBACK_MS) : 0;
  return expand(item, from, now).filter((o) => o.status === 'open' && o.dueAt < now && (!item.repeat || o.dueAt >= item.createdAt));
}

export function overdueOf(items: AgendaItem[], now: number): AgendaOccurrenceInfo[] {
  return items
    .flatMap((item) => overdueOccurrences(item, now).map((o) => toOccurrenceInfo(item, o, now)))
    .sort((a, b) => b.startAt - a.startAt)
    .slice(0, MAX_OVERDUE);
}

export function listAgenda(all: AgendaItem[], q: AgendaListQuery, now: number): AgendaListResult {
  const items = all.filter((item) => matches(item, q));
  const occurrences = items
    .flatMap((item) => expand(item, q.from, q.to).map((o) => toOccurrenceInfo(item, o, now)))
    .filter((o) => q.includeDone || o.status === 'open')
    .sort((a, b) => a.startAt - b.startAt)
    .slice(0, MAX_LISTED);
  const overdue = overdueOf(items, now);
  const referenced = new Set([...occurrences, ...overdue].map((o) => o.itemId));
  return { occurrences, items: items.filter((i) => referenced.has(i.id)).map(toItemInfo), overdue };
}

const doneAt = (m: AgendaItem) => m.completedAt ?? m.updatedAt;

/** Open memos newest first, then done ones by when they were done, newest first. */
export function listMemos(all: AgendaItem[], q: AgendaMemosQuery): AgendaItemInfo[] {
  const memos = all.filter((item) => item.kind === 'memo' && matches(item, q));
  const open = memos.filter((m) => m.status === 'open').sort((a, b) => b.createdAt - a.createdAt);
  const done = q.includeDone ? memos.filter((m) => m.status === 'done').sort((a, b) => doneAt(b) - doneAt(a)) : [];
  return [...open, ...done].map(toItemInfo);
}
