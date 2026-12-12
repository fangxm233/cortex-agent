import { addDays, dateKey, deviceTimeZone, isTimeZone, parseClock, parseDateKey, weekdayOf, zonedParts } from '@/lib/zoned-time';
import type {
  AgendaItemInfo, AgendaItemInput, AgendaKind, AgendaOccurrenceInfo, AgendaScope, AgendaSettings, AgendaUpdateInput,
} from './agenda-types';
import type { DoneSubject } from './agenda-vm';
import {
  MAX_REMINDERS, MAX_REMINDER_MINUTES, defaultRepeatForm, repeatErrors, repeatFormFrom, repeatFromForm,
  type RepeatError, type RepeatForm,
} from './agenda-rules-vm';

// The editor's form model: what the panel edits, how it validates, and how it becomes an
// `agenda.add` input or an `agenda.update` patch. Two kinds: an event (a start, maybe an end) and a
// task (a due time, or none at all: an undated task). Wall clock stays split into date and time
// fields and is joined back into the contract's 'YYYY-MM-DDTHH:mm'. The time fields always hold a
// sensible value, so switching an undated task to a date (or to an event) has something to show;
// an undated task simply does not send them.

export interface AgendaForm {
  kind: AgendaKind;
  title: string;
  /** A task without a due date: no time, zone, repeat or reminders are sent. */
  undated: boolean;
  allDay: boolean;
  startDate: string;
  startTime: string;
  /** Events only: an event without an end is a point in time. */
  hasEnd: boolean;
  endDate: string;
  endTime: string;
  timezone: string;
  location: string;
  projectId: string;
  notes: string;
  reminders: number[];
  repeat: RepeatForm;
}

export interface FormDefaults {
  timeZone: string;
  now: number;
  settings?: AgendaSettings;
  projectId?: string;
}

/** The moment new times are picked from: now, in the editor's zone. */
export interface KindClock {
  now: number;
  timeZone: string;
}

/** Reminder defaults per kind, for a server without a row for one. */
export const FALLBACK_REMINDERS: Record<AgendaKind, number[]> = { event: [15], task: [1440, 120] };
export const MAX_TITLE = 200;
export const MAX_NOTES_BYTES = 8 * 1024;
/** A new task is due at the end of its day. */
export const TASK_DUE_TIME = '23:59';

export function defaultReminders(kind: AgendaKind, settings?: AgendaSettings): number[] {
  return [...(settings?.defaultReminders[kind] ?? FALLBACK_REMINDERS[kind])].sort((a, b) => a - b);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Minutes since an arbitrary epoch for a wall date + clock (zone-free arithmetic). */
function wallMinutes(date: string, clock: string): number {
  const d = parseDateKey(date);
  const c = parseClock(clock) ?? { hour: 0, minute: 0 };
  if (!d) return Number.NaN;
  return Date.UTC(d.year, d.month - 1, d.day, c.hour, c.minute) / 60_000;
}

function fromWallMinutes(minutes: number): { date: string; time: string } {
  const t = new Date(minutes * 60_000);
  return {
    date: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    time: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
  };
}

function currentClock(): KindClock {
  return { now: Date.now(), timeZone: deviceTimeZone() };
}

function today(clock: KindClock): { date: string; minute: number } {
  const now = zonedParts(clock.now, clock.timeZone);
  return { date: dateKey(now), minute: now.hour * 60 + now.minute };
}

type TimeFields = Pick<AgendaForm, 'allDay' | 'startDate' | 'startTime' | 'hasEnd' | 'endDate' | 'endTime'>;

/** An event: the next full hour today (09:00 on another day), an hour long. */
function eventTimes(clock: KindClock, date?: string): TimeFields {
  const now = today(clock);
  const start = date && date !== now.date
    ? { date, time: '09:00' }
    : fromWallMinutes(wallMinutes(now.date, '00:00') + (Math.floor(now.minute / 60) + 1) * 60);
  const end = fromWallMinutes(wallMinutes(start.date, start.time) + 60);
  return { allDay: false, startDate: start.date, startTime: start.time, hasEnd: true, endDate: end.date, endTime: end.time };
}

/** A task: due at 23:59 on the day (today, or tomorrow once today's 23:59 has passed). */
function taskTimes(clock: KindClock, date?: string): TimeFields {
  const now = today(clock);
  const day = date ?? (now.minute >= 23 * 60 + 59 ? addDays(now.date, 1) : now.date);
  return { allDay: false, startDate: day, startTime: TASK_DUE_TIME, hasEnd: false, endDate: day, endTime: TASK_DUE_TIME };
}

const KIND_TIMES: Record<AgendaKind, (clock: KindClock, date?: string) => TimeFields> = { event: eventTimes, task: taskTimes };

export interface NewFormOptions {
  date?: string;
  kind?: AgendaKind;
  /** A task without a date (the Tasks tab's New). */
  undated?: boolean;
}

/** A blank form in the device zone: an event at the next full hour, or a task due tonight. */
export function newAgendaForm(defaults: FormDefaults, opts: NewFormOptions = {}): AgendaForm {
  const kind = opts.kind ?? 'event';
  const undated = kind === 'task' && !!opts.undated;
  const times = KIND_TIMES[kind]({ now: defaults.now, timeZone: defaults.timeZone }, opts.date);
  return {
    kind, title: '', undated, ...times, timezone: defaults.timeZone, location: '', projectId: defaults.projectId ?? '', notes: '',
    reminders: undated ? [] : defaultReminders(kind, defaults.settings), repeat: defaultRepeatForm(times.startDate),
  };
}

function splitWall(wall: string | undefined, fallbackTime: string): { date: string; time: string } {
  const [date = '', time] = (wall ?? '').split('T');
  return { date, time: time ?? fallbackTime };
}

/** An undated task's form: its text, with a due tonight waiting behind the "no date" switch. */
function undatedForm(item: AgendaItemInfo, clock: KindClock): AgendaForm {
  const times = taskTimes(clock);
  return {
    kind: 'task', title: item.title, undated: true, ...times, timezone: clock.timeZone, location: item.location ?? '',
    projectId: item.projectId ?? '', notes: item.notes ?? '', reminders: [], repeat: defaultRepeatForm(times.startDate),
  };
}

/** The editor form for an item, or for one occurrence of a repeating one (its own times and overrides). */
export function formFromItem(item: AgendaItemInfo, occ?: AgendaOccurrenceInfo, clock: KindClock = currentClock()): AgendaForm {
  if (!item.start) return undatedForm(item, clock);
  const override = occ ? item.overrides?.[occ.occurrence] : undefined;
  const start = splitWall(occ?.start ?? item.start, '09:00');
  const end = splitWall(occ ? occ.end : item.end, start.time);
  return {
    kind: item.kind, title: occ?.title ?? item.title, undated: false, allDay: item.allDay ?? false,
    startDate: start.date, startTime: start.time,
    hasEnd: item.kind === 'event' && !!(occ ? occ.end : item.end),
    endDate: end.date || start.date, endTime: end.time,
    timezone: item.timezone ?? clock.timeZone, location: (occ ? occ.location : item.location) ?? '',
    projectId: item.projectId ?? '', notes: override?.notes ?? item.notes ?? '',
    reminders: [...(item.reminders ?? [])].sort((a, b) => a - b), repeat: repeatFormFrom(item.repeat, start.date),
  };
}

function sameList(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Reminders still at the old kind's defaults (or none, from an undated task) follow to the new one's. */
function followReminders(form: AgendaForm, kind: AgendaKind, settings?: AgendaSettings): number[] {
  const atDefaults = form.undated || sameList(form.reminders, defaultReminders(form.kind, settings));
  return atDefaults ? defaultReminders(kind, settings) : form.reminders;
}

/**
 * Switch kind. An event becoming a task keeps its start as the due and drops the end; a dated task
 * becoming an event keeps its time as a point in time; an undated task becoming an event gets the
 * next full hour, an hour long.
 */
export function changeKind(form: AgendaForm, kind: AgendaKind, settings?: AgendaSettings, clock: KindClock = currentClock()): AgendaForm {
  if (kind === form.kind) return form;
  const reminders = followReminders(form, kind, settings);
  if (kind === 'task') return { ...form, kind, undated: false, hasEnd: false, reminders };
  const times = form.undated ? eventTimes(clock) : { hasEnd: false };
  return { ...form, kind, undated: false, ...times, reminders };
}

/** The task's "no date" switch: on drops its time (and so its repeat and reminders); off brings back
 *  the due it had, with the task's default reminders. */
export function setUndated(form: AgendaForm, undated: boolean, settings?: AgendaSettings): AgendaForm {
  if (form.kind !== 'task' || form.undated === undated) return form;
  if (undated) return { ...form, undated, reminders: [], repeat: { ...form.repeat, preset: 'none' } };
  return { ...form, undated, reminders: defaultReminders('task', settings) };
}

/** Move the start; the end keeps its distance and a weekly rule on the old weekday follows. */
export function changeStart(form: AgendaForm, date: string, time: string): AgendaForm {
  const before = wallMinutes(form.startDate, form.startTime);
  const after = wallMinutes(date, time);
  const next = { ...form, startDate: date, startTime: time };
  if (Number.isFinite(before) && Number.isFinite(after)) {
    const end = fromWallMinutes(wallMinutes(form.endDate, form.endTime) + (after - before));
    Object.assign(next, { endDate: end.date, endTime: end.time });
  }
  const oldDay = parseDateKey(form.startDate) ? weekdayOf(form.startDate) : -1;
  if (parseDateKey(date) && sameList(form.repeat.weekdays, [oldDay])) {
    next.repeat = { ...form.repeat, weekdays: [weekdayOf(date)] };
  }
  return next;
}

/** An event's end: on, an hour after the start; off, a point in time. */
export function setHasEnd(form: AgendaForm, hasEnd: boolean): AgendaForm {
  if (!hasEnd) return { ...form, hasEnd };
  const end = fromWallMinutes(wallMinutes(form.startDate, form.allDay ? '00:00' : form.startTime) + (form.allDay ? 0 : 60));
  return { ...form, hasEnd, endDate: end.date, endTime: end.time };
}

export type FormError = 'title' | 'start' | 'end' | 'timezone' | 'reminders' | 'notes' | RepeatError;

function startValid(form: AgendaForm): boolean {
  return !!parseDateKey(form.startDate) && (form.allDay || !!parseClock(form.startTime));
}

function endValid(form: AgendaForm): boolean {
  if (form.kind !== 'event' || !form.hasEnd || !startValid(form)) return true;
  const clock = (time: string) => (form.allDay ? '00:00' : time);
  const end = wallMinutes(form.endDate, clock(form.endTime));
  return Number.isFinite(end) && (form.allDay || !!parseClock(form.endTime))
    && end >= wallMinutes(form.startDate, clock(form.startTime));
}

export function formErrors(form: AgendaForm): FormError[] {
  const text: [FormError, boolean][] = [
    ['title', form.title.trim().length > 0 && form.title.trim().length <= MAX_TITLE],
    ['notes', new TextEncoder().encode(form.notes).length <= MAX_NOTES_BYTES],
  ];
  if (form.undated) return text.filter(([, ok]) => !ok).map(([error]) => error);
  const checks: [FormError, boolean][] = [
    text[0],
    ['start', startValid(form)],
    ['end', endValid(form)],
    ['timezone', isTimeZone(form.timezone)],
    ['reminders', form.reminders.length <= MAX_REMINDERS && form.reminders.every((m) => m >= 0 && m <= MAX_REMINDER_MINUTES)],
    text[1],
  ];
  return [...checks.filter(([, ok]) => !ok).map(([error]) => error), ...repeatErrors(form.repeat, form.startDate)];
}

export function wallStart(form: AgendaForm): string {
  return form.allDay ? form.startDate : `${form.startDate}T${form.startTime}`;
}

export function wallEnd(form: AgendaForm): string | undefined {
  if (form.kind !== 'event' || !form.hasEnd) return undefined;
  return form.allDay ? form.endDate : `${form.endDate}T${form.endTime}`;
}

/** The text every item has, empty fields left out. */
function textInput(form: AgendaForm): AgendaItemInput {
  const input: AgendaItemInput = { kind: form.kind, title: form.title.trim() };
  if (form.location.trim()) input.location = form.location.trim();
  if (form.projectId) input.projectId = form.projectId;
  if (form.notes.trim()) input.notes = form.notes;
  return input;
}

/** The `agenda.add` input; an undated task sends only its text. */
export function addInput(form: AgendaForm): AgendaItemInput {
  const input = textInput(form);
  if (form.undated) return input;
  Object.assign(input, { allDay: form.allDay, start: wallStart(form), timezone: form.timezone, reminders: [...form.reminders] });
  const end = wallEnd(form);
  if (end) input.end = end;
  const repeat = repeatFromForm(form.repeat);
  if (repeat) input.repeat = repeat;
  return input;
}

export type PatchField = keyof AgendaItemInput;
/** The patch the UI sends: it can clear a wake but never set one. */
export type EditorPatch = AgendaUpdateInput['patch'];

function fieldValues(form: AgendaForm): Record<PatchField, unknown> {
  return {
    kind: form.kind, title: form.title.trim(), allDay: form.allDay, start: wallStart(form), end: wallEnd(form) ?? '',
    timezone: form.timezone, location: form.location.trim(), projectId: form.projectId, notes: form.notes,
    reminders: [...form.reminders].sort((a, b) => a - b), repeat: repeatFromForm(form.repeat),
  };
}

/** What an undated task has: the server rejects time fields on one. */
const TEXT_FIELDS: PatchField[] = ['kind', 'title', 'location', 'projectId', 'notes'];

function comparedFields(form: AgendaForm, values: Record<PatchField, unknown>): PatchField[] {
  if (form.undated) return TEXT_FIELDS;
  const keys = Object.keys(values) as PatchField[];
  // A task has no end: the server drops an event's when it becomes one.
  return form.kind === 'task' ? keys.filter((key) => key !== 'end') : keys;
}

/** The contract fields whose value differs between two forms. A task gaining or losing its date
 *  changes its start, even when the form's time fields stay as they were. */
export function changedFields(initial: AgendaForm, form: AgendaForm): PatchField[] {
  const before = fieldValues(initial);
  const after = fieldValues(form);
  const changed = comparedFields(form, after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  if (initial.undated === form.undated || changed.includes('start')) return changed;
  return [...changed, 'start'];
}

/**
 * The `agenda.update` patch: changed fields only. An emptied text field is sent as '' (which clears
 * it) and a removed repeat rule as null. A task losing its date sends `start: null`; an undated task
 * gaining one sends every time field, so the server fills in none of its own.
 */
export function buildPatch(initial: AgendaForm, form: AgendaForm): EditorPatch {
  const values = fieldValues(form);
  const patch: Record<string, unknown> = initial.undated && !form.undated ? { ...addInput(form) } : {};
  for (const key of changedFields(initial, form)) patch[key] = values[key];
  if (form.undated && !initial.undated) patch.start = null;
  return patch as EditorPatch;
}

/** Fields a single occurrence can carry on its own (the server's override shape). */
const OCCURRENCE_FIELDS: ReadonlySet<PatchField> = new Set(['start', 'end', 'title', 'location', 'notes']);

/** Scopes offered when saving changes to one occurrence of a repeating item; a repeating task loses
 *  its date only as a whole series. */
export function saveScopes(item: Pick<AgendaItemInfo, 'repeat'>, changed: PatchField[], form?: Pick<AgendaForm, 'undated'>): AgendaScope[] {
  if (!item.repeat) return [];
  if (form?.undated) return ['all'];
  return changed.every((field) => OCCURRENCE_FIELDS.has(field)) ? ['this', 'following', 'all'] : ['following', 'all'];
}

function shiftWall(wall: string, dayDelta: number, time: string | undefined): string {
  const [date] = wall.split('T');
  const moved = addDays(date, dayDelta);
  return time ? `${moved}T${time}` : moved;
}

/**
 * A patch made on one occurrence, applied to the whole series: a moved start moves the series'
 * own start by the same number of days (to the new clock), so the rule keeps its first date.
 */
export function seriesPatch(patch: EditorPatch, item: Pick<AgendaItemInfo, 'start' | 'end'>, occ: Pick<AgendaOccurrenceInfo, 'start'>): EditorPatch {
  if (!patch.start) return patch;
  const [occDate] = occ.start.split('T');
  const [newDate, newTime] = patch.start.split('T');
  const delta = Math.round((wallMinutes(newDate, '00:00') - wallMinutes(occDate, '00:00')) / 1440);
  const next: EditorPatch = { ...patch, start: shiftWall(item.start ?? occ.start, delta, newTime) };
  if (patch.end) {
    const [endDate, endTime] = patch.end.split('T');
    const endDelta = Math.round((wallMinutes(endDate, '00:00') - wallMinutes(occDate, '00:00')) / 1440);
    next.end = shiftWall(item.start ?? occ.start, endDelta, endTime);
  }
  return next;
}

/** The task the editor's done button flips, or null: an event, or a repeating task opened without a
 *  particular occurrence. */
export function editorDoneSubject(item: AgendaItemInfo, occurrence?: AgendaOccurrenceInfo): DoneSubject | null {
  if (item.kind !== 'task') return null;
  if (occurrence) return { itemId: occurrence.itemId, occurrence: occurrence.occurrence, repeating: occurrence.repeating, status: occurrence.status };
  if (item.repeat) return null;
  return { itemId: item.id, occurrence: (item.start ?? '').slice(0, 10), repeating: false, status: item.status };
}
