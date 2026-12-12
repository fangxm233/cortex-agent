// Field checks shared by add and update. Every write goes through `normalizeFields`, so a stored
// item always has a valid zone, matching start/end forms and a sane repeat rule, and an undated task
// none of those at all.

import { t } from '@core/i18n.js';
import type { AgendaDatedItem, AgendaItem, AgendaKind, AgendaRepeat, AgendaUndatedTask } from '@core/types/agenda.js';
import { datePart, isValidTimeZone, parseWall } from './zoned-time.js';

export type AgendaErrorCode = 'invalid-args' | 'not-found';

/** Carries a ui-service error code; the message is already localized. */
export class AgendaError extends Error {
  constructor(readonly code: AgendaErrorCode, message: string) {
    super(message);
  }
}

export function invalid(key: string, params?: Record<string, string | number>): AgendaError {
  return new AgendaError('invalid-args', t(key, params));
}

export const MAX_TITLE = 200;
export const MAX_LOCATION = 500;
export const MAX_NOTES_BYTES = 8 * 1024;
export const MAX_REMINDERS = 8;
export const MAX_REMINDER_MINUTES = 86_400;
const MAX_INTERVAL = 999;
const MAX_COUNT = 5000;

/** The user-editable fields of an event or a dated task. */
export type AgendaDatedFields = Pick<AgendaDatedItem,
  'kind' | 'title' | 'allDay' | 'start' | 'end' | 'timezone' | 'location' | 'projectId' | 'notes' | 'reminders' | 'repeat'>;
/** The user-editable fields of an undated task. */
export type AgendaUndatedFields = Pick<AgendaUndatedTask, 'kind' | 'title' | 'location' | 'projectId' | 'notes'>;
export type AgendaFields = AgendaDatedFields | AgendaUndatedFields;

/** A candidate before checks: anything may be missing or loosely typed. */
export type FieldCandidate = { [K in keyof AgendaDatedFields]?: unknown };

/** The fields only a dated item has: an undated task rejects them, and becoming one drops them. */
export const DATED_ONLY_FIELDS = ['allDay', 'start', 'end', 'timezone', 'reminders', 'repeat'] as const;

/** Events and tasks with a due date: everything on the calendar. (The item overload is last so
 *  that `items.filter(isDated)` narrows.) */
export function isDated(fields: AgendaFields): fields is AgendaDatedFields;
export function isDated(item: AgendaItem): item is AgendaDatedItem;
export function isDated(x: AgendaItem | AgendaFields): boolean {
  return 'start' in x && typeof x.start === 'string';
}

/** No value: absent, null or ''. */
export function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

export interface ValidateContext {
  projectExists: (id: string) => boolean;
}

function checkKind(kind: unknown): AgendaKind {
  if (kind !== 'event' && kind !== 'task') throw invalid('agenda.err.kind');
  return kind;
}

function checkTitle(title: unknown): string {
  const text = typeof title === 'string' ? title.trim() : '';
  if (!text || text.length > MAX_TITLE) throw invalid('agenda.err.title');
  return text;
}

function checkZone(tz: unknown): string {
  if (typeof tz !== 'string' || !isValidTimeZone(tz)) throw invalid('agenda.err.timezone', { tz: String(tz) });
  return tz;
}

/** A wall string in the form `allDay` asks for; a timed value given to an all-day item keeps its date. */
function checkWall(value: unknown, allDay: boolean, errKey: string): string {
  const w = typeof value === 'string' ? parseWall(value) : null;
  if (!w || (!allDay && w.dateOnly)) throw invalid(errKey, { value: String(value) });
  return allDay ? datePart(value as string) : (value as string);
}

function checkOptionalText(value: unknown, fits: (s: string) => boolean, errKey: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !fits(value)) throw invalid(errKey);
  return value;
}

export function checkReminders(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > MAX_REMINDERS) throw invalid('agenda.err.reminders');
  const ok = value.every((m) => Number.isInteger(m) && m >= 0 && m <= MAX_REMINDER_MINUTES);
  if (!ok) throw invalid('agenda.err.reminders');
  return [...new Set(value as number[])].sort((a, b) => b - a);
}

function badRepeat(reason: string): never {
  throw invalid('agenda.err.repeat', { reason });
}

function checkWeekdays(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) badRepeat('weekdays must be a non-empty list of 0-6');
  if (!value.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) badRepeat('weekdays must be 0 (Sun) to 6 (Sat)');
  return [...new Set(value as number[])].sort((a, b) => a - b);
}

function checkEnding(r: Record<string, unknown>, startDate: string): Pick<AgendaRepeat, 'until' | 'count'> {
  const hasUntil = r.until !== undefined && r.until !== null;
  const hasCount = r.count !== undefined && r.count !== null;
  if (hasUntil && hasCount) badRepeat('until and count cannot both be set');
  if (hasUntil) {
    const w = typeof r.until === 'string' ? parseWall(r.until) : null;
    if (!w || !w.dateOnly || (r.until as string) < startDate) badRepeat('until must be a YYYY-MM-DD date on or after start');
    return { until: r.until as string };
  }
  if (hasCount) {
    if (!Number.isInteger(r.count) || (r.count as number) < 1 || (r.count as number) > MAX_COUNT) badRepeat(`count must be 1-${MAX_COUNT}`);
    return { count: r.count as number };
  }
  return {};
}

export function checkRepeat(value: unknown, startDate: string): AgendaRepeat | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') badRepeat('expected an object');
  const r = value as Record<string, unknown>;
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(r.freq as string)) badRepeat('freq must be daily, weekly, monthly or yearly');
  const interval = r.interval ?? 1;
  if (!Number.isInteger(interval) || (interval as number) < 1 || (interval as number) > MAX_INTERVAL) badRepeat(`interval must be 1-${MAX_INTERVAL}`);
  const weekdays = r.freq === 'weekly' ? checkWeekdays(r.weekdays) : undefined;
  return {
    freq: r.freq as AgendaRepeat['freq'], interval: interval as number,
    ...(weekdays ? { weekdays } : {}), ...checkEnding(r, startDate),
  };
}

function checkProject(value: unknown, ctx: ValidateContext): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !ctx.projectExists(value)) throw invalid('agenda.err.project', { project: String(value) });
  return value;
}

function checkTimes(c: FieldCandidate, kind: AgendaKind): Pick<AgendaDatedFields, 'allDay' | 'start' | 'end'> {
  if (isBlank(c.start)) throw invalid('agenda.err.eventStart');
  const allDay = typeof c.allDay === 'boolean' ? c.allDay : (typeof c.start === 'string' && c.start.length === 10);
  const start = checkWall(c.start, allDay, 'agenda.err.start');
  if (isBlank(c.end)) return { allDay, start };
  // A task is due at one time; only an event can span.
  if (kind !== 'event') throw invalid('agenda.err.taskEnd');
  const end = checkWall(c.end, allDay, 'agenda.err.end');
  if (end < start) throw invalid('agenda.err.end', { value: end });
  return { allDay, start, end };
}

const fitsLocation = (s: string) => s.length <= MAX_LOCATION;
const fitsNotes = (s: string) => Buffer.byteLength(s, 'utf8') <= MAX_NOTES_BYTES;

/** An empty value stands for "not set": a form may send `allDay: false` or `reminders: []` for an
 *  undated task. */
function isSet(value: unknown): boolean {
  if (isBlank(value) || value === false) return false;
  return !(Array.isArray(value) && value.length === 0);
}

/** The fields every kind shares. */
function commonFields(c: FieldCandidate, ctx: ValidateContext): Pick<AgendaUndatedFields, 'title' | 'location' | 'notes' | 'projectId'> {
  const location = checkOptionalText(c.location, fitsLocation, 'agenda.err.location');
  const notes = checkOptionalText(c.notes, fitsNotes, 'agenda.err.notes');
  const projectId = checkProject(c.projectId, ctx);
  return { title: checkTitle(c.title), ...(location ? { location } : {}), ...(notes ? { notes } : {}), ...(projectId ? { projectId } : {}) };
}

function normalizeUndated(c: FieldCandidate, ctx: ValidateContext): AgendaUndatedFields {
  if (DATED_ONLY_FIELDS.some((key) => isSet(c[key]))) throw invalid('agenda.err.undatedTask');
  return { kind: 'task', ...commonFields(c, ctx) };
}

function normalizeDated(c: FieldCandidate, kind: AgendaKind, ctx: ValidateContext): AgendaDatedFields {
  const times = checkTimes(c, kind);
  const repeat = checkRepeat(c.repeat, datePart(times.start));
  const { title, ...rest } = commonFields(c, ctx);
  return {
    kind, title, ...times, timezone: checkZone(c.timezone), ...rest,
    reminders: checkReminders(c.reminders ?? []), ...(repeat ? { repeat } : {}),
  };
}

/** Check and normalize a full set of fields; throws an `AgendaError` naming the first problem. A task
 *  without a start is undated; an event needs one. */
export function normalizeFields(c: FieldCandidate, ctx: ValidateContext): AgendaFields {
  const kind = checkKind(c.kind);
  return kind === 'task' && isBlank(c.start) ? normalizeUndated(c, ctx) : normalizeDated(c, kind, ctx);
}

/** Override text fields share the item limits. */
export function checkOverrideText(field: 'title' | 'location' | 'notes', value: unknown): string | undefined {
  if (field === 'title') return checkTitle(value);
  return checkOptionalText(value, field === 'location' ? fitsLocation : fitsNotes, `agenda.err.${field}`);
}
