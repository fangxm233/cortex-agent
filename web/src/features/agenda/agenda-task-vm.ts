import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { formatSpan, type TimeLang } from '@/i18n/time-format';
import { addDays, clockKey, dateKey, parseDateKey, zonedDateKey, zonedOffsetEqual, zonedParts, zonedToEpoch } from '@/lib/zoned-time';
import type { AgendaItemInfo, AgendaItemInput } from './agenda-types';
import { MAX_TITLE, TASK_DUE_TIME } from './agenda-form-vm';
import { dayRelative, daysBetween, zoneShortName } from './agenda-vm';

// The Tasks tab: every task, dated or not, grouped by when it is due — overdue, today, within a
// week, later, no date — with the done ones in a collapsed group at the end. A row shows the due
// in the task's own zone (a conference deadline reads "23:59 AoE") and how far away it is.

export type TaskGroupKey = 'overdue' | 'today' | 'week' | 'later' | 'undated' | 'done';
export const TASK_GROUPS: TaskGroupKey[] = ['overdue', 'today', 'week', 'later', 'undated', 'done'];
/** The later group shows this many before "N more". */
export const LATER_SHOWN = 5;

export interface TaskDue {
  /** The occurrence date the due belongs to (the next open one for a repeating task). */
  occurrence: string;
  /** The task's own wall clock: 'YYYY-MM-DD' (all day) or 'YYYY-MM-DDTHH:mm'. */
  wall: string;
  timezone: string;
  allDay: boolean;
  /** When it turns overdue: its time, or the end of its all-day date. */
  at: number;
  /** Its day in the display zone. */
  date: string;
}

export interface TaskRow {
  item: AgendaItemInfo;
  due: TaskDue | null;
  overdue: boolean;
}

export interface TaskGroup {
  key: TaskGroupKey;
  rows: TaskRow[];
}

function wallOf(epoch: number, timeZone: string): string {
  const parts = zonedParts(epoch, timeZone);
  return `${dateKey(parts)}T${clockKey(parts)}`;
}

/** The due a task shows: its next open occurrence's when it repeats, else its own; null undated. */
export function taskDue(item: AgendaItemInfo, displayZone: string): TaskDue | null {
  if (!item.start || !item.timezone) return null;
  const timezone = item.timezone;
  const allDay = !!item.allDay;
  const occurrence = item.nextDue?.occurrence ?? item.start.slice(0, 10);
  if (allDay) {
    return { occurrence, wall: occurrence, timezone, allDay, at: zonedToEpoch(addDays(occurrence, 1), '00:00', timezone), date: occurrence };
  }
  const at = item.nextDue?.startAt ?? zonedToEpoch(item.start.slice(0, 10), item.start.slice(11, 16), timezone);
  return { occurrence, wall: item.nextDue ? wallOf(at, timezone) : item.start, timezone, allDay, at, date: zonedDateKey(at, displayZone) };
}

function groupOf(row: TaskRow, today: string): TaskGroupKey {
  if (row.item.status === 'done') return 'done';
  if (!row.due) return 'undated';
  if (row.overdue) return 'overdue';
  if (row.due.date === today) return 'today';
  return row.due.date <= addDays(today, 7) ? 'week' : 'later';
}

const BY_DUE = (a: TaskRow, b: TaskRow) => (a.due?.at ?? 0) - (b.due?.at ?? 0);
const ORDER: Record<TaskGroupKey, (a: TaskRow, b: TaskRow) => number> = {
  overdue: BY_DUE, today: BY_DUE, week: BY_DUE, later: BY_DUE,
  undated: (a, b) => b.item.createdAt - a.item.createdAt,
  done: (a, b) => (b.item.completedAt ?? b.item.updatedAt) - (a.item.completedAt ?? a.item.updatedAt),
};

/** The tab's groups, in order, empty ones left out. */
export function taskGroups(tasks: AgendaItemInfo[], now: number, displayZone: string): TaskGroup[] {
  const today = zonedDateKey(now, displayZone);
  const groups = new Map<TaskGroupKey, TaskRow[]>(TASK_GROUPS.map((key) => [key, []]));
  for (const item of tasks) {
    const due = taskDue(item, displayZone);
    const row = { item, due, overdue: item.status !== 'done' && !!due && due.at <= now };
    groups.get(groupOf(row, today))?.push(row);
  }
  return TASK_GROUPS.map((key) => ({ key, rows: [...(groups.get(key) ?? [])].sort(ORDER[key]) })).filter((g) => g.rows.length);
}

function monthDay(date: string, L: Vocab): string {
  const d = parseDateKey(date);
  return d ? fmt(L.timeMonthDay, { month: L.timeMonths.split(',')[d.month - 1], day: d.day }) : date;
}

/** `Dec 14 23:59 AoE` · `12月14日 23:59`: the due in the task's own zone, named when it reads
 *  differently from the display zone; just the date for an all-day task. */
export function taskWhen(due: TaskDue, displayZone: string, L: Vocab): string {
  const [date, clock] = due.wall.split('T');
  if (!clock) return monthDay(date, L);
  const own = due.timezone === displayZone || zonedOffsetEqual(due.at, due.timezone, displayZone);
  return own ? `${monthDay(date, L)} ${clock}` : `${monthDay(date, L)} ${clock} ${zoneShortName(due.timezone, L)}`;
}

/** `in 3 days` · `in 5h` (today) · `overdue 3 days` · `overdue 4h`. */
export function taskRelative(row: TaskRow, now: number, displayZone: string, L: Vocab, lang: TimeLang): string {
  if (!row.due) return '';
  const today = zonedDateKey(now, displayZone);
  const days = daysBetween(row.due.date, today);
  if (row.overdue) return days >= 1 ? fmt(L.agOverdueDays, { n: days }) : fmt(L.agOverdueBy, { span: formatSpan(now - row.due.at, lang) });
  if (row.due.date === today && !row.due.allDay) return fmt(L.timeUntil, { span: formatSpan(row.due.at - now, lang) });
  return dayRelative(row.due.date, today, L);
}

/** The task a quick-add line makes: under the project filter, due at 23:59 on the picked date (the
 *  default reminders follow on the server); null for a blank line. */
export function quickTaskInput(text: string, projectFilter: string, due?: { date: string; timeZone: string }): AgendaItemInput | null {
  const title = text.trim().slice(0, MAX_TITLE);
  if (!title) return null;
  const input: AgendaItemInput = { kind: 'task', title };
  if (projectFilter) input.projectId = projectFilter;
  if (due) Object.assign(input, { start: `${due.date}T${TASK_DUE_TIME}`, timezone: due.timeZone, allDay: false });
  return input;
}

/** The notes' first non-empty line, for the row's faint excerpt. */
export function taskExcerpt(notes: string | undefined): string {
  return (notes ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}
