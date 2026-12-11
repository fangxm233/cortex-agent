import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { addDays, dateKey, deviceTimeZone, isTimeZone, parseClock, parseDateKey, weekdayOf, zonedParts } from '@/lib/zoned-time';
import type {
  AgendaFreq, AgendaItemInfo, AgendaItemInput, AgendaKind, AgendaOccurrenceInfo, AgendaRepeat,
  AgendaScope, AgendaSettings, AgendaTimedKind, AgendaUpdateInput,
} from './agenda-types';
import type { DoneSubject } from './agenda-vm';

// The editor's form model: what the panel edits, how it validates, and how it becomes an
// `agenda.add` input or an `agenda.update` patch. Wall clock stays split into date and time fields
// (the native inputs' formats) and is joined back into the contract's 'YYYY-MM-DDTHH:mm'. A memo
// has no time at all: its form leaves the time fields blank until it turns into a timed kind.

export type RepeatPreset = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom';
export type RepeatEnd = 'never' | 'until' | 'count';

export const REPEAT_PRESETS: RepeatPreset[] = ['none', 'daily', 'weekly', 'monthly', 'yearly', 'custom'];
export const REPEAT_ENDS: RepeatEnd[] = ['never', 'until', 'count'];
export const REPEAT_UNITS: AgendaFreq[] = ['daily', 'weekly', 'monthly', 'yearly'];

export interface RepeatForm {
  preset: RepeatPreset;
  interval: number;
  unit: AgendaFreq;
  weekdays: number[];
  end: RepeatEnd;
  until: string;
  count: number;
}

export interface AgendaForm {
  kind: AgendaKind;
  title: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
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

/** Reminder defaults per timed kind, for a server that has no row for one yet; a memo has none. */
export const FALLBACK_REMINDERS: Record<AgendaTimedKind, number[]> = { event: [15], deadline: [1440, 120], milestone: [0] };
export const MAX_TITLE = 200;
export const MAX_NOTES_BYTES = 8 * 1024;
export const MAX_REPEAT = 999;

function defaultReminders(kind: AgendaKind, settings?: AgendaSettings): number[] {
  if (kind === 'memo') return [];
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

export function defaultRepeatForm(startDate: string): RepeatForm {
  return { preset: 'none', interval: 1, unit: 'weekly', weekdays: [weekdayOf(startDate)], end: 'never', until: '', count: 10 };
}

function defaultStart(defaults: FormDefaults, date: string | undefined): { date: string; time: string } {
  const now = zonedParts(defaults.now, defaults.timeZone);
  const today = `${now.year}-${pad(now.month)}-${pad(now.day)}`;
  if (date && date !== today) return { date, time: '09:00' };
  return { date: today, time: `${pad(Math.min(now.hour + 1, 23))}:00` };
}

/** A memo's form: no time fields until it becomes a timed kind (`changeKind` fills them then). */
const UNTIMED = { allDay: false, startDate: '', startTime: '', hasEnd: false, endDate: '', endTime: '', timezone: '' } as const;

/** A blank form: today's next full hour (or 09:00 on a picked day), one hour long, device zone. */
export function newAgendaForm(defaults: FormDefaults, opts: { date?: string; kind?: AgendaKind } = {}): AgendaForm {
  const kind = opts.kind ?? 'event';
  const start = defaultStart(defaults, opts.date);
  const end = fromWallMinutes(Math.min(wallMinutes(start.date, start.time) + 60, wallMinutes(start.date, '23:59')));
  const form: AgendaForm = {
    kind, title: '', allDay: false, startDate: start.date, startTime: start.time,
    hasEnd: kind === 'event', endDate: end.date, endTime: end.time, timezone: defaults.timeZone,
    location: '', projectId: defaults.projectId ?? '', notes: '', reminders: defaultReminders(kind, defaults.settings),
    repeat: defaultRepeatForm(start.date),
  };
  return kind === 'memo' ? { ...form, ...UNTIMED } : form;
}

function splitWall(wall: string | undefined, fallbackTime: string): { date: string; time: string } {
  const [date = '', time] = (wall ?? '').split('T');
  return { date, time: time ?? fallbackTime };
}

export function repeatFormFrom(repeat: AgendaRepeat | undefined, startDate: string): RepeatForm {
  const base = defaultRepeatForm(startDate);
  if (!repeat) return base;
  const custom = repeat.interval > 1;
  return {
    ...base,
    preset: custom ? 'custom' : repeat.freq,
    interval: repeat.interval,
    unit: repeat.freq,
    weekdays: repeat.weekdays?.length ? [...repeat.weekdays].sort() : base.weekdays,
    end: repeat.until ? 'until' : repeat.count ? 'count' : 'never',
    until: repeat.until ?? '',
    count: repeat.count ?? base.count,
  };
}

/** The editor form for a series, or for one occurrence of it (its own times and overrides). */
export function formFromItem(item: AgendaItemInfo, occ?: AgendaOccurrenceInfo): AgendaForm {
  const override = occ ? item.overrides?.[occ.occurrence] : undefined;
  const start = splitWall(occ?.start ?? item.start, '09:00');
  const end = splitWall(occ ? occ.end : item.end, start.time);
  const form: AgendaForm = {
    kind: item.kind, title: occ?.title ?? item.title, allDay: item.allDay ?? false,
    startDate: start.date, startTime: start.time,
    hasEnd: item.kind === 'event' && !!(occ ? occ.end : item.end),
    endDate: end.date || start.date, endTime: end.time,
    timezone: item.timezone ?? '', location: (occ ? occ.location : item.location) ?? '',
    projectId: item.projectId ?? '', notes: override?.notes ?? item.notes ?? '',
    reminders: [...(item.reminders ?? [])].sort((a, b) => a - b), repeat: repeatFormFrom(item.repeat, start.date),
  };
  return item.kind === 'memo' ? { ...form, ...UNTIMED } : form;
}

function sameList(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** The moment a memo's new time is picked from: now, in the editor's zone. */
export interface KindClock {
  now: number;
  timeZone: string;
}

type TimeFields = Pick<AgendaForm, 'allDay' | 'startDate' | 'startTime' | 'hasEnd' | 'endDate' | 'endTime'>;

/** Event: the next full hour, an hour long. */
function eventTimes(today: string, minuteOfDay: number): TimeFields {
  const start = fromWallMinutes(wallMinutes(today, '00:00') + (Math.floor(minuteOfDay / 60) + 1) * 60);
  const end = fromWallMinutes(wallMinutes(start.date, start.time) + 60);
  return { allDay: false, startDate: start.date, startTime: start.time, hasEnd: true, endDate: end.date, endTime: end.time };
}

const LAST_MINUTE = 23 * 60 + 59;

/** The time a memo takes on as each timed kind: a deadline due tonight at 23:59 (tomorrow once that
 *  has passed), an event at the next full hour, a milestone today, all day. */
const MEMO_TIMES: Record<AgendaTimedKind, (today: string, minuteOfDay: number) => TimeFields> = {
  deadline: (today, minute) => ({
    allDay: false, startDate: minute >= LAST_MINUTE ? addDays(today, 1) : today, startTime: '23:59', hasEnd: false, endDate: '', endTime: '',
  }),
  event: eventTimes,
  milestone: (today) => ({ allDay: true, startDate: today, startTime: '09:00', hasEnd: false, endDate: today, endTime: '10:00' }),
};

function memoTimes(kind: AgendaTimedKind, form: AgendaForm, clock: KindClock): Partial<AgendaForm> {
  const now = zonedParts(clock.now, clock.timeZone);
  const times = MEMO_TIMES[kind](dateKey(now), now.hour * 60 + now.minute);
  return { ...times, timezone: form.timezone || clock.timeZone, repeat: defaultRepeatForm(times.startDate) };
}

function currentClock(): KindClock {
  return { now: Date.now(), timeZone: deviceTimeZone() };
}

/** Switch kind; reminders still at the old kind's defaults follow to the new kind's. A memo turning
 *  timed without a time yet gets one (`MEMO_TIMES`); any other switch keeps the times as they are. */
export function changeKind(form: AgendaForm, kind: AgendaKind, settings?: AgendaSettings, clock: KindClock = currentClock()): AgendaForm {
  const keepReminders = form.kind !== 'memo' && !sameList(form.reminders, defaultReminders(form.kind, settings));
  const timing = kind !== 'memo' && !form.startDate ? memoTimes(kind, form, clock) : {};
  return {
    ...form, kind, hasEnd: kind === 'event' && form.hasEnd, ...timing,
    reminders: keepReminders ? form.reminders : defaultReminders(kind, settings),
  };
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

export function toggleWeekday(repeat: RepeatForm, day: number): RepeatForm {
  const has = repeat.weekdays.includes(day);
  const weekdays = has ? repeat.weekdays.filter((d) => d !== day) : [...repeat.weekdays, day];
  return { ...repeat, weekdays: weekdays.sort() };
}

export type FormError =
  | 'title' | 'start' | 'end' | 'timezone' | 'interval' | 'weekdays' | 'until' | 'count' | 'reminders' | 'notes';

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

function inRange(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_REPEAT;
}

function repeatErrors(form: AgendaForm): FormError[] {
  const r = form.repeat;
  if (r.preset === 'none') return [];
  const errors: FormError[] = [];
  if (r.preset === 'custom' && !inRange(r.interval)) errors.push('interval');
  if (repeatFreq(r) === 'weekly' && r.weekdays.length === 0) errors.push('weekdays');
  if (r.end === 'until' && (!parseDateKey(r.until) || r.until < form.startDate)) errors.push('until');
  if (r.end === 'count' && !inRange(r.count)) errors.push('count');
  return errors;
}

export function formErrors(form: AgendaForm): FormError[] {
  const text: [FormError, boolean][] = [
    ['title', form.title.trim().length > 0 && form.title.trim().length <= MAX_TITLE],
    ['notes', new TextEncoder().encode(form.notes).length <= MAX_NOTES_BYTES],
  ];
  if (form.kind === 'memo') return text.filter(([, ok]) => !ok).map(([error]) => error);
  const checks: [FormError, boolean][] = [
    text[0],
    ['start', startValid(form)],
    ['end', endValid(form)],
    ['timezone', isTimeZone(form.timezone)],
    ['reminders', form.reminders.length <= MAX_REMINDERS && form.reminders.every((m) => m >= 0 && m <= MAX_REMINDER_MINUTES)],
    text[1],
  ];
  return [...checks.filter(([, ok]) => !ok).map(([error]) => error), ...repeatErrors(form)];
}

function repeatFreq(r: RepeatForm): AgendaFreq {
  return r.preset === 'custom' || r.preset === 'none' ? r.unit : r.preset;
}

export function repeatFromForm(r: RepeatForm): AgendaRepeat | null {
  if (r.preset === 'none') return null;
  const freq = repeatFreq(r);
  const repeat: AgendaRepeat = { freq, interval: r.preset === 'custom' ? r.interval : 1 };
  if (freq === 'weekly') repeat.weekdays = [...r.weekdays].sort();
  if (r.end === 'until') repeat.until = r.until;
  if (r.end === 'count') repeat.count = r.count;
  return repeat;
}

export function wallStart(form: AgendaForm): string {
  return form.allDay ? form.startDate : `${form.startDate}T${form.startTime}`;
}

export function wallEnd(form: AgendaForm): string | undefined {
  if (form.kind !== 'event' || !form.hasEnd) return undefined;
  return form.allDay ? form.endDate : `${form.endDate}T${form.endTime}`;
}

/** A memo's input: its text and project, nothing about time. */
function memoInput(form: AgendaForm): AgendaItemInput {
  const input: AgendaItemInput = { kind: 'memo', title: form.title.trim() };
  if (form.projectId) input.projectId = form.projectId;
  if (form.notes.trim()) input.notes = form.notes;
  return input;
}

/** The `agenda.add` input; empty optional text is left out. */
export function addInput(form: AgendaForm): AgendaItemInput {
  if (form.kind === 'memo') return memoInput(form);
  const input: AgendaItemInput = {
    kind: form.kind, title: form.title.trim(), allDay: form.allDay, start: wallStart(form),
    timezone: form.timezone, reminders: [...form.reminders],
  };
  const end = wallEnd(form);
  if (end) input.end = end;
  if (form.location.trim()) input.location = form.location.trim();
  if (form.projectId) input.projectId = form.projectId;
  if (form.notes.trim()) input.notes = form.notes;
  const repeat = repeatFromForm(form.repeat);
  if (repeat) input.repeat = repeat;
  return input;
}

type PatchField = keyof AgendaItemInput;
/** The patch the UI sends: it can clear a wake but never set one. */
export type EditorPatch = AgendaUpdateInput['patch'];

function fieldValues(form: AgendaForm): Record<PatchField, unknown> {
  return {
    kind: form.kind, title: form.title.trim(), allDay: form.allDay, start: wallStart(form), end: wallEnd(form) ?? '',
    timezone: form.timezone, location: form.location.trim(), projectId: form.projectId, notes: form.notes,
    reminders: [...form.reminders].sort((a, b) => a - b), repeat: repeatFromForm(form.repeat),
  };
}

/** What a memo keeps: the server drops the rest when an item becomes one. */
const MEMO_FIELDS: PatchField[] = ['kind', 'title', 'projectId', 'notes'];

/** The contract fields whose value differs between two forms (a memo's own fields only, for a memo). */
export function changedFields(initial: AgendaForm, form: AgendaForm): PatchField[] {
  const before = fieldValues(initial);
  const after = fieldValues(form);
  const keys = form.kind === 'memo' ? MEMO_FIELDS : Object.keys(after) as PatchField[];
  return keys.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

/**
 * The `agenda.update` patch: changed fields only. An emptied text field is sent as '' (which
 * clears it), and a removed repeat rule as null. A memo turning timed sends all its time fields, so
 * the server fills in none of its own.
 */
export function buildPatch(initial: AgendaForm, form: AgendaForm): EditorPatch {
  const values = fieldValues(form);
  const patch: Record<string, unknown> = initial.kind === 'memo' && form.kind !== 'memo' ? { ...addInput(form) } : {};
  for (const key of changedFields(initial, form)) patch[key] = values[key];
  return patch as EditorPatch;
}

/** Fields a single occurrence can carry on its own (the server's override shape). */
const OCCURRENCE_FIELDS: ReadonlySet<PatchField> = new Set(['start', 'end', 'title', 'location', 'notes']);

/** Scopes offered when saving changes to one occurrence of a repeating item; a series becomes a
 *  memo only as a whole. */
export function saveScopes(item: Pick<AgendaItemInfo, 'repeat'>, changed: PatchField[], kind?: AgendaKind): AgendaScope[] {
  if (!item.repeat) return [];
  if (kind === 'memo') return ['all'];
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

// ── Reminders ───────────────────────────────────────────────────────────────

export const REMINDER_PRESETS = [0, 10, 30, 60, 1440, 10080];
export const MAX_REMINDERS = 8;
export const MAX_REMINDER_MINUTES = 86_400;

export type ReminderUnit = 'm' | 'h' | 'd' | 'w';
export const REMINDER_UNITS: ReminderUnit[] = ['m', 'h', 'd', 'w'];
const UNIT_MINUTES: Record<ReminderUnit, number> = { m: 1, h: 60, d: 1440, w: 10080 };
const UNIT_WORD = { m: 'timeUnitM', h: 'timeUnitH', d: 'timeUnitD', w: 'timeUnitW' } as const;

export function toggleReminder(list: number[], minutes: number): number[] {
  const next = list.includes(minutes) ? list.filter((m) => m !== minutes) : [...list, minutes];
  return next.sort((a, b) => a - b);
}

/** Minutes for a custom amount, or null when it is not a whole positive amount within 60 days. */
export function customReminder(amount: number, unit: ReminderUnit): number | null {
  const minutes = amount * UNIT_MINUTES[unit];
  return Number.isInteger(amount) && amount > 0 && minutes <= MAX_REMINDER_MINUTES ? minutes : null;
}

function largestUnit(minutes: number): ReminderUnit {
  return [...REMINDER_UNITS].reverse().find((unit) => minutes % UNIT_MINUTES[unit] === 0) ?? 'm';
}

/** `At time` · `10m before` / `准时` · `提前10分钟`. */
export function reminderLabel(minutes: number, L: Vocab): string {
  if (minutes === 0) return L.agRemindAtTime;
  const unit = largestUnit(minutes);
  return fmt(L.agRemindBefore, { span: `${minutes / UNIT_MINUTES[unit]}${L[UNIT_WORD[unit]]}` });
}

// ── Repeat summary ──────────────────────────────────────────────────────────

function weekdayList(days: number[], L: Vocab): string {
  const names = L.agWeekdaysShort.split(',');
  return days.map((d) => names[d]).join(L.agListSep);
}

function monthDay(date: string, L: Vocab): string {
  const d = parseDateKey(date);
  return d ? fmt(L.timeMonthDay, { month: L.timeMonths.split(',')[d.month - 1], day: d.day }) : date;
}

function ruleText(repeat: AgendaRepeat, startDate: string, L: Vocab): string {
  const n = repeat.interval;
  const days = weekdayList(repeat.weekdays?.length ? repeat.weekdays : [weekdayOf(startDate)], L);
  const day = Number(startDate.slice(8, 10));
  const texts: Record<AgendaFreq, () => string> = {
    daily: () => (n === 1 ? L.agRuleDaily : fmt(L.agRuleDailyN, { n })),
    weekly: () => fmt(n === 1 ? L.agRuleWeekly : L.agRuleWeeklyN, { n, days }),
    monthly: () => fmt(n === 1 ? L.agRuleMonthly : L.agRuleMonthlyN, { n, day }),
    yearly: () => fmt(n === 1 ? L.agRuleYearly : L.agRuleYearlyN, { n, date: monthDay(startDate, L) }),
  };
  return texts[repeat.freq]();
}

/** `Every week on Mon, Wed · until Dec 31` · `每周一、周三 · 到 12月31日`; '' for none. */
export function repeatSummary(repeat: AgendaRepeat | null | undefined, startDate: string, L: Vocab): string {
  if (!repeat) return '';
  const parts = [ruleText(repeat, startDate, L)];
  if (repeat.until) parts.push(fmt(L.agRuleUntil, { date: monthDay(repeat.until, L) }));
  if (repeat.count) parts.push(fmt(L.agRuleCount, { n: repeat.count }));
  return parts.join(' · ');
}

/** The deadline or memo the editor's done button flips, or null: neither, or a repeating deadline
 *  opened without a particular occurrence. */
export function editorDoneSubject(item: AgendaItemInfo, occurrence?: AgendaOccurrenceInfo): DoneSubject | null {
  if (item.kind === 'memo') return { itemId: item.id, occurrence: '', repeating: false, status: item.status };
  if (item.kind !== 'deadline') return null;
  if (occurrence) return { itemId: occurrence.itemId, occurrence: occurrence.occurrence, repeating: occurrence.repeating, status: occurrence.status };
  if (item.repeat) return null;
  return { itemId: item.id, occurrence: (item.start ?? '').slice(0, 10), repeating: false, status: item.status };
}

