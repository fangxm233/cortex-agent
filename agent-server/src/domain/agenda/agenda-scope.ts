// Updates and removals by scope, as pure functions over items:
//   this      — an override (update) or an exdate (removal) for one occurrence;
//   following — the series ends the day before, and a new series starts at the occurrence;
//   all       — the series itself changes.

import type { AgendaItem, AgendaOverride, AgendaPatch, AgendaScope } from '@core/types/agenda.js';
import { AgendaError, END_ERRORS, checkOverrideText, checkReminders, checkRepeat, invalid, normalizeFields, type AgendaFields, type FieldCandidate, type ValidateContext } from './agenda-validate.js';
import { baseWalls, isSeriesDate, seriesIndex, timingOf } from './recurrence.js';
import { t } from '@core/i18n.js';
import { addDays, datePart, parseWall } from './zoned-time.js';

export interface ScopeContext extends ValidateContext {
  now: number;
  newId: () => string;
}

const FIELD_KEYS = ['kind', 'title', 'allDay', 'start', 'end', 'timezone', 'location', 'projectId', 'notes', 'reminders', 'repeat'] as const;
const OPTIONAL_KEYS = ['end', 'location', 'projectId', 'notes', 'repeat'] as const;

export function fieldsOf(item: AgendaItem): AgendaFields {
  const out: Record<string, unknown> = {};
  for (const key of FIELD_KEYS) if (item[key] !== undefined) out[key] = item[key];
  return out as AgendaFields;
}

/** Toggling all-day without new times keeps the date, and a new timed start defaults to 09:00. */
function convertAllDay(base: AgendaFields, patch: AgendaPatch, out: FieldCandidate): void {
  if (patch.allDay === undefined || patch.allDay === base.allDay || patch.start !== undefined) return;
  out.start = patch.allDay ? datePart(base.start) : `${datePart(base.start)}T09:00`;
  if (patch.end === undefined) delete out.end;
}

/** Patch over current fields: undefined keeps a value, null or '' clears an optional one. */
export function mergePatch(base: AgendaFields, patch: AgendaPatch): FieldCandidate {
  const out: FieldCandidate = { ...base };
  for (const key of FIELD_KEYS) {
    const value = patch[key];
    if (value !== undefined) out[key] = value;
  }
  for (const key of OPTIONAL_KEYS) if (out[key] === null || out[key] === '') delete out[key];
  convertAllDay(base, patch, out);
  // Only events have an end: switching an event to another kind drops it.
  if (out.kind !== 'event' && patch.end === undefined) delete out.end;
  return out;
}

/** Write normalized fields onto an item and derive its instants. */
export function withFields(item: AgendaItem, fields: AgendaFields, now: number): AgendaItem {
  const next: AgendaItem = { ...item };
  for (const key of OPTIONAL_KEYS) delete next[key];
  Object.assign(next, fields);
  const timing = timingOf(next, next.start, next.end);
  next.startAt = timing.startAt;
  if (timing.endAt !== undefined) next.endAt = timing.endAt;
  else delete next.endAt;
  if (next.kind !== 'deadline') next.status = 'open';
  if (!next.repeat) {
    delete next.exdates;
    delete next.overrides;
  }
  next.updatedAt = now;
  return next;
}

function applyStatusAndWake(item: AgendaItem, patch: AgendaPatch): void {
  if (patch.wake === null) delete item.wake;
  else if (patch.wake) item.wake = { sessionId: patch.wake.sessionId };
  if (patch.status === undefined) return;
  if (item.repeat) throw invalid('agenda.err.repeatingStatus');
  if (patch.status === 'done' && item.kind !== 'deadline') throw invalid('agenda.err.doneEvent');
  item.status = patch.status;
}

/** Scope `all`: `patch.start` is the series start (a client editing from an occurrence rebases it). */
export function applyAll(item: AgendaItem, patch: AgendaPatch, ctx: ScopeContext): AgendaItem {
  const fields = normalizeFields(mergePatch(fieldsOf(item), patch), ctx);
  const next = withFields(item, fields, ctx.now);
  applyStatusAndWake(next, patch);
  return next;
}

export function requireOccurrence(item: AgendaItem, occurrence: string): void {
  if (!isSeriesDate(item, occurrence)) {
    throw new AgendaError('not-found', t('agenda.err.occurrence', { occurrence, id: item.id }));
  }
}

const SERIES_ONLY: Array<keyof AgendaPatch> = ['kind', 'allDay', 'timezone', 'projectId', 'reminders', 'repeat'];

function sameValue(key: keyof AgendaPatch, value: unknown, item: AgendaItem): boolean {
  if (key === 'reminders') return JSON.stringify(checkReminders(value)) === JSON.stringify(item.reminders);
  if (key === 'repeat') return JSON.stringify(checkRepeat(value, datePart(item.start))) === JSON.stringify(item.repeat);
  const current = item[key as keyof AgendaItem];
  return (value ?? '') === (current ?? '');
}

function rejectSeriesFields(item: AgendaItem, patch: AgendaPatch): void {
  for (const key of SERIES_ONLY) {
    if (patch[key] !== undefined && !sameValue(key, patch[key], item)) throw invalid('agenda.err.thisField', { field: key });
  }
}

function overrideTimes(item: AgendaItem, patch: AgendaPatch, ov: AgendaOverride): void {
  const check = (value: string, key: string) => {
    const w = parseWall(value);
    if (!w || w.dateOnly !== item.allDay) throw invalid(key, { value });
    return value;
  };
  if (typeof patch.start === 'string') ov.start = check(patch.start, 'agenda.err.start');
  if (patch.end === undefined) return;
  if (patch.end && item.kind !== 'event') throw invalid(END_ERRORS[item.kind]);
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
function pruneOverride(item: AgendaItem, date: string, ov: AgendaOverride): AgendaOverride {
  const base = baseWalls(item, date);
  if (ov.start === base.start) delete ov.start;
  if (ov.end === base.end) delete ov.end;
  for (const field of ['title', 'location', 'notes'] as const) if (ov[field] === item[field]) delete ov[field];
  if (ov.status === 'open') delete ov.status;
  return ov;
}

export function applyThis(item: AgendaItem, occurrence: string, patch: AgendaPatch, ctx: ScopeContext): AgendaItem {
  requireOccurrence(item, occurrence);
  rejectSeriesFields(item, patch);
  const ov: AgendaOverride = { ...item.overrides?.[occurrence] };
  overrideTimes(item, patch, ov);
  overrideTexts(patch, ov);
  if (patch.status === 'done' && item.kind !== 'deadline') throw invalid('agenda.err.doneEvent');
  if (patch.status) ov.status = patch.status;
  const start = ov.start ?? baseWalls(item, occurrence).start;
  if (ov.end && ov.end < start) throw invalid('agenda.err.end', { value: ov.end });
  const overrides = { ...item.overrides };
  if (Object.keys(pruneOverride(item, occurrence, ov)).length) overrides[occurrence] = ov;
  else delete overrides[occurrence];
  const next: AgendaItem = { ...item, overrides, updatedAt: ctx.now };
  if (!Object.keys(overrides).length) delete next.overrides;
  applyStatusAndWake(next, { wake: patch.wake });
  return next;
}

function partition<V>(record: Record<string, V> | undefined, date: string): [Record<string, V>, Record<string, V>] {
  const before: Record<string, V> = {};
  const after: Record<string, V> = {};
  for (const [key, value] of Object.entries(record ?? {})) (key < date ? before : after)[key] = value;
  return [before, after];
}

function setKeyed(item: AgendaItem, exdates: string[], overrides: Record<string, AgendaOverride>): void {
  if (exdates.length) item.exdates = exdates;
  else delete item.exdates;
  if (Object.keys(overrides).length) item.overrides = overrides;
  else delete item.overrides;
}

/** End a series the day before `date`. */
function truncate(item: AgendaItem, date: string, now: number): AgendaItem {
  const { count: _count, ...repeat } = item.repeat!;
  const next: AgendaItem = { ...item, repeat: { ...repeat, until: addDays(date, -1) }, updatedAt: now };
  setKeyed(next, (item.exdates ?? []).filter((d) => d < date), partition(item.overrides, date)[0]);
  next.reminderState = partition(item.reminderState, date)[0];
  return next;
}

/** The series from `date` on, as a new item; null when `date` is the first occurrence. */
export function splitFollowing(item: AgendaItem, date: string, ctx: ScopeContext): { old: AgendaItem; next: AgendaItem } | null {
  requireOccurrence(item, date);
  const index = seriesIndex(item, date);
  if (index <= 0) return null;
  const base = baseWalls(item, date);
  const { count, ...repeat } = item.repeat!;
  const next: AgendaItem = {
    ...item, id: ctx.newId(), start: base.start, ...(base.end ? { end: base.end } : {}),
    repeat: count ? { ...repeat, count: count - index } : repeat,
    reminderState: partition(item.reminderState, date)[1], updatedAt: ctx.now,
  };
  delete next.icsUid;
  setKeyed(next, (item.exdates ?? []).filter((d) => d >= date), partition(item.overrides, date)[1]);
  return { old: truncate(item, date, ctx.now), next: withFields(next, fieldsOf(next), ctx.now) };
}

export function effectiveScope(item: AgendaItem, occurrence: string | undefined, scope: AgendaScope | undefined): AgendaScope {
  if (!item.repeat || !occurrence) return 'all';
  return scope ?? 'this';
}

/** The item after removing occurrences by scope; null when the whole item goes. */
export function removeScoped(item: AgendaItem, occurrence: string | undefined, scope: AgendaScope | undefined, now: number): AgendaItem | null {
  const effective = effectiveScope(item, occurrence, scope);
  if (effective === 'all') return null;
  requireOccurrence(item, occurrence!);
  if (effective === 'following') return seriesIndex(item, occurrence!) <= 0 ? null : truncate(item, occurrence!, now);
  const exdates = [...new Set([...(item.exdates ?? []), occurrence!])].sort();
  const { [occurrence!]: _dropped, ...overrides } = item.overrides ?? {};
  const { [occurrence!]: _state, ...reminderState } = item.reminderState;
  const next: AgendaItem = { ...item, reminderState, updatedAt: now };
  setKeyed(next, exdates, overrides);
  return next;
}
