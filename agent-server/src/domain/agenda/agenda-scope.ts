// Updates and removals by scope, as pure functions over items:
//   this      — an override (update) or an exdate (removal) for one occurrence;
//   following — the series ends the day before, and a new series starts at the occurrence;
//   all       — the series itself changes.
// An undated task has no occurrences, so every change to one is scope `all`; so is clearing a
// series' due date.

import type {
  AgendaDatedItem, AgendaItem, AgendaOverride, AgendaPatch, AgendaScope, AgendaSettings, AgendaUndatedTask,
} from '@core/types/agenda.js';
import {
  AgendaError, DATED_ONLY_FIELDS, checkOverrideText, checkReminders, checkRepeat, invalid, isBlank, isDated, normalizeFields,
  type AgendaDatedFields, type AgendaFields, type AgendaUndatedFields, type FieldCandidate, type ValidateContext,
} from './agenda-validate.js';
import { baseWalls, isSeriesDate, seriesIndex, timingOf } from './recurrence.js';
import { t } from '@core/i18n.js';
import { addDays, datePart, parseWall } from './zoned-time.js';

export interface ScopeContext extends ValidateContext {
  now: number;
  newId: () => string;
  /** What an undated task given a due date starts from. */
  settings: Pick<AgendaSettings, 'defaultTimezone' | 'defaultReminders'>;
}

const FIELD_KEYS = ['kind', 'title', 'allDay', 'start', 'end', 'timezone', 'location', 'projectId', 'notes', 'reminders', 'repeat'] as const;
const UNDATED_FIELD_KEYS = ['kind', 'title', 'location', 'projectId', 'notes'] as const;
const OPTIONAL_KEYS = ['end', 'location', 'projectId', 'notes', 'repeat'] as const;

export function fieldsOf(item: AgendaItem): AgendaFields {
  const source: Record<string, unknown> = { ...item };
  const out: Record<string, unknown> = {};
  for (const key of isDated(item) ? FIELD_KEYS : UNDATED_FIELD_KEYS) if (source[key] !== undefined) out[key] = source[key];
  return out as AgendaFields;
}

/** Toggling all-day without new times keeps the date, and a new timed start defaults to 09:00. */
function convertAllDay(base: AgendaDatedFields, patch: AgendaPatch, out: FieldCandidate): void {
  if (patch.allDay === undefined || patch.allDay === base.allDay || patch.start !== undefined) return;
  out.start = patch.allDay ? datePart(base.start) : `${datePart(base.start)}T09:00`;
  if (patch.end === undefined) delete out.end;
}

/** Patch over current fields: undefined keeps a value, null or '' clears an optional one. A task
 *  whose start is cleared becomes undated and loses every time field. */
export function mergePatch(base: AgendaFields, patch: AgendaPatch): FieldCandidate {
  const out: FieldCandidate = { ...base };
  for (const key of FIELD_KEYS) {
    const value = patch[key];
    if (value !== undefined) out[key] = value;
  }
  for (const key of [...OPTIONAL_KEYS, 'start'] as const) if (isBlank(out[key])) delete out[key];
  if (!isDated(base)) return out;
  if (out.kind === 'task' && out.start === undefined) {
    for (const key of DATED_ONLY_FIELDS) delete out[key];
    return out;
  }
  convertAllDay(base, patch, out);
  // Only events have an end: an event turning into a task is due at its start.
  if (out.kind !== 'event' && patch.end === undefined) delete out.end;
  return out;
}

/** An undated task given a due date takes the default zone and the task reminders. */
function withDatedDefaults(c: FieldCandidate, settings: ScopeContext['settings']): FieldCandidate {
  const kind = c.kind === 'event' ? 'event' : 'task';
  return { ...c, timezone: c.timezone ?? settings.defaultTimezone, reminders: c.reminders ?? settings.defaultReminders[kind] };
}

/** Write normalized fields onto an item, dated or undated as the fields say. */
export function withFields(item: AgendaItem, fields: AgendaFields, now: number): AgendaItem {
  return isDated(fields) ? datedFrom(item, fields, now) : undatedFrom(item, fields, now);
}

/** An undated task keeps the item's identity, text and done state; every time field and the wake go. */
function undatedFrom(item: AgendaItem, fields: AgendaUndatedFields, now: number): AgendaUndatedTask {
  // A series holds its done state per occurrence; those go with the dates.
  const status = isDated(item) && item.repeat ? 'open' : item.status;
  return {
    id: item.id, ...fields, status, createdBy: item.createdBy,
    ...(item.icsUid ? { icsUid: item.icsUid } : {}),
    ...(status === 'done' && item.completedAt ? { completedAt: item.completedAt } : {}),
    reminderState: {}, createdAt: item.createdAt, updatedAt: now,
  };
}

/** Occurrence changes the kind can hold: only a task is done, only an event has an end. */
function fitOverrides(item: AgendaDatedItem): void {
  if (!item.overrides) return;
  const drop = item.kind === 'task' ? 'end' : 'status';
  const overrides: Record<string, AgendaOverride> = {};
  for (const [date, ov] of Object.entries(item.overrides)) {
    const { [drop]: _dropped, ...rest } = ov;
    if (Object.keys(rest).length) overrides[date] = rest;
  }
  if (Object.keys(overrides).length) item.overrides = overrides;
  else delete item.overrides;
}

/** Dated fields onto an item, with its instants derived. */
function datedFrom(item: AgendaItem, fields: AgendaDatedFields, now: number): AgendaDatedItem {
  const next: AgendaDatedItem = isDated(item) ? { ...item } : { ...item, ...fields, startAt: 0 };
  for (const key of OPTIONAL_KEYS) delete next[key];
  Object.assign(next, fields);
  const timing = timingOf(next, next.start, next.end);
  next.startAt = timing.startAt;
  if (timing.endAt !== undefined) next.endAt = timing.endAt;
  else delete next.endAt;
  // Only a single task holds a done state; an event never, a series per occurrence.
  if (next.kind !== 'task' || next.repeat) next.status = 'open';
  if (next.status !== 'done') delete next.completedAt;
  if (!next.repeat) {
    delete next.exdates;
    delete next.overrides;
  }
  fitOverrides(next);
  next.updatedAt = now;
  return next;
}

function applyWake(item: AgendaItem, wake: AgendaPatch['wake']): void {
  if (wake === undefined) return;
  if (!isDated(item)) {
    if (wake) throw invalid('agenda.err.undatedTask');
    return;
  }
  if (wake === null) delete item.wake;
  else item.wake = { sessionId: wake.sessionId };
}

function applyStatusAndWake(item: AgendaItem, patch: AgendaPatch, now: number): void {
  applyWake(item, patch.wake);
  if (patch.status === undefined) return;
  if (isDated(item) && item.repeat) throw invalid('agenda.err.repeatingStatus');
  if (patch.status === 'done' && item.kind !== 'task') throw invalid('agenda.err.doneEvent');
  if (patch.status === item.status) return;
  item.status = patch.status;
  if (patch.status === 'done') item.completedAt = now;
  else delete item.completedAt;
}

/** Scope `all`: `patch.start` is the series start (a client editing from an occurrence rebases it). */
export function applyAll(item: AgendaItem, patch: AgendaPatch, ctx: ScopeContext): AgendaItem {
  let candidate = mergePatch(fieldsOf(item), patch);
  if (!isDated(item) && candidate.start !== undefined) candidate = withDatedDefaults(candidate, ctx.settings);
  const next = withFields(item, normalizeFields(candidate, ctx), ctx.now);
  applyStatusAndWake(next, patch, ctx.now);
  return next;
}

export function requireOccurrence(item: AgendaDatedItem, occurrence: string): void {
  if (!isSeriesDate(item, occurrence)) {
    throw new AgendaError('not-found', t('agenda.err.occurrence', { occurrence, id: item.id }));
  }
}

const SERIES_ONLY: Array<keyof AgendaPatch> = ['kind', 'allDay', 'timezone', 'projectId', 'reminders', 'repeat'];

function sameValue(key: keyof AgendaPatch, value: unknown, item: AgendaDatedItem): boolean {
  if (key === 'reminders') return JSON.stringify(checkReminders(value)) === JSON.stringify(item.reminders);
  if (key === 'repeat') return JSON.stringify(checkRepeat(value, datePart(item.start))) === JSON.stringify(item.repeat);
  const current = item[key as keyof AgendaDatedItem];
  return (value ?? '') === (current ?? '');
}

function rejectSeriesFields(item: AgendaDatedItem, patch: AgendaPatch): void {
  for (const key of SERIES_ONLY) {
    if (patch[key] !== undefined && !sameValue(key, patch[key], item)) throw invalid('agenda.err.thisField', { field: key });
  }
}

function overrideTimes(item: AgendaDatedItem, patch: AgendaPatch, ov: AgendaOverride): void {
  const check = (value: string, key: string) => {
    const w = parseWall(value);
    if (!w || w.dateOnly !== item.allDay) throw invalid(key, { value });
    return value;
  };
  if (typeof patch.start === 'string') ov.start = check(patch.start, 'agenda.err.start');
  if (patch.end === undefined) return;
  if (patch.end && item.kind !== 'event') throw invalid('agenda.err.taskEnd');
  if (patch.end) ov.end = check(patch.end, 'agenda.err.end');
  else delete ov.end;
}

function overrideTexts(patch: AgendaPatch, ov: AgendaOverride): void {
  for (const field of ['title', 'location', 'notes'] as const) {
    if (patch[field] === undefined) continue;
    const value = checkOverrideText(field, patch[field]);
    if (value === undefined) delete ov[field];
    else ov[field] = value;
  }
}

/** Drop override fields that equal the series value, so an undone change leaves no trace. */
function pruneOverride(item: AgendaDatedItem, date: string, ov: AgendaOverride): AgendaOverride {
  const base = baseWalls(item, date);
  if (ov.start === base.start) delete ov.start;
  if (ov.end === base.end) delete ov.end;
  for (const field of ['title', 'location', 'notes'] as const) if (ov[field] === item[field]) delete ov[field];
  if (ov.status === 'open') delete ov.status;
  return ov;
}

export function applyThis(item: AgendaDatedItem, occurrence: string, patch: AgendaPatch, ctx: ScopeContext): AgendaDatedItem {
  requireOccurrence(item, occurrence);
  rejectSeriesFields(item, patch);
  const ov: AgendaOverride = { ...item.overrides?.[occurrence] };
  overrideTimes(item, patch, ov);
  overrideTexts(patch, ov);
  if (patch.status === 'done' && item.kind !== 'task') throw invalid('agenda.err.doneEvent');
  if (patch.status) ov.status = patch.status;
  const start = ov.start ?? baseWalls(item, occurrence).start;
  if (ov.end && ov.end < start) throw invalid('agenda.err.end', { value: ov.end });
  const overrides = { ...item.overrides };
  if (Object.keys(pruneOverride(item, occurrence, ov)).length) overrides[occurrence] = ov;
  else delete overrides[occurrence];
  const next: AgendaDatedItem = { ...item, overrides, updatedAt: ctx.now };
  if (!Object.keys(overrides).length) delete next.overrides;
  applyStatusAndWake(next, { wake: patch.wake }, ctx.now);
  return next;
}

function partition<V>(record: Record<string, V> | undefined, date: string): [Record<string, V>, Record<string, V>] {
  const before: Record<string, V> = {};
  const after: Record<string, V> = {};
  for (const [key, value] of Object.entries(record ?? {})) (key < date ? before : after)[key] = value;
  return [before, after];
}

function setKeyed(item: AgendaDatedItem, exdates: string[], overrides: Record<string, AgendaOverride>): void {
  if (exdates.length) item.exdates = exdates;
  else delete item.exdates;
  if (Object.keys(overrides).length) item.overrides = overrides;
  else delete item.overrides;
}

/** End a series the day before `date`. */
function truncate(item: AgendaDatedItem, date: string, now: number): AgendaDatedItem {
  const { count: _count, ...repeat } = item.repeat!;
  const next: AgendaDatedItem = { ...item, repeat: { ...repeat, until: addDays(date, -1) }, updatedAt: now };
  setKeyed(next, (item.exdates ?? []).filter((d) => d < date), partition(item.overrides, date)[0]);
  next.reminderState = partition(item.reminderState, date)[0];
  return next;
}

/** The series from `date` on, as a new item; null when `date` is the first occurrence. */
export function splitFollowing(item: AgendaDatedItem, date: string, ctx: ScopeContext): { old: AgendaDatedItem; next: AgendaItem } | null {
  requireOccurrence(item, date);
  const index = seriesIndex(item, date);
  if (index <= 0) return null;
  const base = baseWalls(item, date);
  const { count, ...repeat } = item.repeat!;
  const next: AgendaDatedItem = {
    ...item, id: ctx.newId(), start: base.start, ...(base.end ? { end: base.end } : {}),
    repeat: count ? { ...repeat, count: count - index } : repeat,
    reminderState: partition(item.reminderState, date)[1], updatedAt: ctx.now,
  };
  delete next.icsUid;
  setKeyed(next, (item.exdates ?? []).filter((d) => d >= date), partition(item.overrides, date)[1]);
  return { old: truncate(item, date, ctx.now), next: withFields(next, fieldsOf(next), ctx.now) };
}

export function effectiveScope(item: AgendaItem, occurrence: string | undefined, scope: AgendaScope | undefined): AgendaScope {
  if (!isDated(item) || !item.repeat || !occurrence) return 'all';
  return scope ?? 'this';
}

/** The item after removing occurrences by scope; null when the whole item goes. */
export function removeScoped(item: AgendaItem, occurrence: string | undefined, scope: AgendaScope | undefined, now: number): AgendaItem | null {
  const effective = effectiveScope(item, occurrence, scope);
  if (effective === 'all' || !isDated(item)) return null;
  requireOccurrence(item, occurrence!);
  if (effective === 'following') return seriesIndex(item, occurrence!) <= 0 ? null : truncate(item, occurrence!, now);
  const exdates = [...new Set([...(item.exdates ?? []), occurrence!])].sort();
  const { [occurrence!]: _dropped, ...overrides } = item.overrides ?? {};
  const { [occurrence!]: _state, ...reminderState } = item.reminderState;
  const next: AgendaDatedItem = { ...item, reminderState, updatedAt: now };
  setKeyed(next, exdates, overrides);
  return next;
}
