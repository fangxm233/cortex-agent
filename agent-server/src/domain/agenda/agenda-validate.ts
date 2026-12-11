// Field checks shared by add and update. Every write goes through `normalizeFields`, so a stored
// item always has a valid zone, matching start/end forms and a sane repeat rule, and a memo none of
// those at all.

import { t } from '@core/i18n.js';
import type { AgendaItem, AgendaKind, AgendaMemo, AgendaRepeat, AgendaTimedItem, AgendaTimedKind } from '@core/types/agenda.js';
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

/** The user-editable fields of a timed item. */
export type AgendaTimedFields = Pick<AgendaTimedItem,
  'kind' | 'title' | 'allDay' | 'start' | 'end' | 'timezone' | 'location' | 'projectId' | 'notes' | 'reminders' | 'repeat'>;
/** The user-editable fields of a memo. */
export type AgendaMemoFields = Pick<AgendaMemo, 'kind' | 'title' | 'projectId' | 'notes'>;
export type AgendaFields = AgendaTimedFields | AgendaMemoFields;

/** A candidate before checks: anything may be missing or loosely typed. */
export type FieldCandidate = { [K in keyof AgendaTimedFields]?: unknown };

/** The fields only a timed item has; a memo rejects them, and turning into one drops them. */
export const TIMED_ONLY_FIELDS = ['allDay', 'start', 'end', 'timezone', 'location', 'reminders', 'repeat'] as const;

export function isTimed(item: AgendaItem): item is AgendaTimedItem {
  return item.kind !== 'memo';
}

export interface ValidateContext {
  projectExists: (id: string) => boolean;
}

function checkKind(kind: unknown): AgendaKind {
  if (kind !== 'event' && kind !== 'deadline' && kind !== 'milestone' && kind !== 'memo') throw invalid('agenda.err.kind');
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

/** Only events span time; the other kinds are a single point. */
export const END_ERRORS: Record<Exclude<AgendaTimedKind, 'event'>, string> = {
  deadline: 'agenda.err.deadlineEnd',
  milestone: 'agenda.err.milestoneEnd',
};

function checkTimes(c: FieldCandidate, kind: AgendaTimedKind): Pick<AgendaTimedFields, 'allDay' | 'start' | 'end'> {
  const allDay = typeof c.allDay === 'boolean' ? c.allDay : (typeof c.start === 'string' && c.start.length === 10);
  const start = checkWall(c.start, allDay, 'agenda.err.start');
  if (c.end === undefined || c.end === null || c.end === '') return { allDay, start };
  if (kind !== 'event') throw invalid(END_ERRORS[kind]);
  const end = checkWall(c.end, allDay, 'agenda.err.end');
  if (end < start) throw invalid('agenda.err.end', { value: end });
  return { allDay, start, end };
}

const fitsLocation = (s: string) => s.length <= MAX_LOCATION;
const fitsNotes = (s: string) => Buffer.byteLength(s, 'utf8') <= MAX_NOTES_BYTES;

/** An empty value stands for "not set": a form may send `allDay: false` or `reminders: []` for a memo. */
function isSet(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === false) return false;
  return !(Array.isArray(value) && value.length === 0);
}

function normalizeMemo(c: FieldCandidate, ctx: ValidateContext): AgendaMemoFields {
  if (TIMED_ONLY_FIELDS.some((key) => isSet(c[key]))) throw invalid('agenda.err.memoTime');
  const notes = checkOptionalText(c.notes, fitsNotes, 'agenda.err.notes');
  const projectId = checkProject(c.projectId, ctx);
  return { kind: 'memo', title: checkTitle(c.title), ...(notes ? { notes } : {}), ...(projectId ? { projectId } : {}) };
}

/** Check and normalize a full set of fields; throws an `AgendaError` naming the first problem. */
export function normalizeFields(c: FieldCandidate, ctx: ValidateContext): AgendaFields {
  const kind = checkKind(c.kind);
  return kind === 'memo' ? normalizeMemo(c, ctx) : normalizeTimed(c, kind, ctx);
}

function normalizeTimed(c: FieldCandidate, kind: AgendaTimedKind, ctx: ValidateContext): AgendaTimedFields {
  const times = checkTimes(c, kind);
  const location = checkOptionalText(c.location, fitsLocation, 'agenda.err.location');
  const notes = checkOptionalText(c.notes, fitsNotes, 'agenda.err.notes');
  const projectId = checkProject(c.projectId, ctx);
  const repeat = checkRepeat(c.repeat, datePart(times.start));
  return {
    kind, title: checkTitle(c.title), ...times, timezone: checkZone(c.timezone),
    ...(location ? { location } : {}), ...(notes ? { notes } : {}), ...(projectId ? { projectId } : {}),
    reminders: checkReminders(c.reminders ?? []), ...(repeat ? { repeat } : {}),
  };
}

/** Override text fields share the item limits. */
export function checkOverrideText(field: 'title' | 'location' | 'notes', value: unknown): string | undefined {
  if (field === 'title') return checkTitle(value);
  return checkOptionalText(value, field === 'location' ? fitsLocation : fitsNotes, `agenda.err.${field}`);
}
