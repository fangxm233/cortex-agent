// A calendar file → agenda drafts. VEVENT and VTODO entries are grouped by UID: the entry without
// RECURRENCE-ID is the series, the others become its overrides (or exdates when cancelled). A
// VTODO with no DUE or DTSTART is a memo.
// Anything outside the supported subset degrades to something useful plus a warning.

import { t } from '@core/i18n.js';
import type { AgendaOverride, AgendaRepeat, AgendaStatus, AgendaTimedKind } from '@core/types/agenda.js';
import { invalid, MAX_LOCATION, MAX_NOTES_BYTES, MAX_TITLE } from './agenda-validate.js';
import { findAll, parseComponents, prop, textOf, type IcsComponent } from './ics-text.js';
import { durationMinutes, readAlarms, readRrule, readTime, readTimes, wallIn, type IcsTime } from './ics-values.js';
import { lastSeriesDate, occurrenceOn, timingOf } from './recurrence.js';
import { addDays, datePart, epochToWall, formatWall, isValidTimeZone } from './zoned-time.js';

export const MAX_ICS_BYTES = 5 * 1024 * 1024;
export const MAX_ICS_ITEMS = 2000;
const ENTRY_TYPES = new Set(['VEVENT', 'VTODO']);

interface IcsDraftBase {
  icsUid: string;
  title: string;
  notes?: string;
  status: AgendaStatus;
  /** X-CORTEX-PROJECT from a Cortex export. */
  projectHint?: string;
}

export interface IcsMemoDraft extends IcsDraftBase {
  kind: 'memo';
  /** COMPLETED of a done to-do. */
  completedAt?: number;
}

export interface IcsTimedDraft extends IcsDraftBase {
  kind: AgendaTimedKind;
  allDay: boolean;
  start: string;
  end?: string;
  timezone: string;
  location?: string;
  notes?: string;
  /** Null: the file had no alarm for it (the importer may apply defaults). */
  reminders: number[] | null;
  repeat?: AgendaRepeat;
  exdates: string[];
  overrides: Record<string, AgendaOverride>;
}

export type IcsDraft = IcsTimedDraft | IcsMemoDraft;

export interface IcsParseOptions {
  defaultTimezone: string;
  now: number;
  /** Drop items (and whole series) that ended before now. */
  onlyFuture: boolean;
}

export interface IcsParseResult {
  drafts: IcsDraft[];
  /** Entries in the file (series count once). */
  total: number;
  /** Entries dropped as past or unusable. */
  dropped: number;
  warnings: string[];
}

interface Ctx {
  opts: IcsParseOptions;
  warn: (key: string, params: Record<string, string | number>) => void;
}

function clip(title: string, field: string, value: string | undefined, fits: (s: string) => boolean, cut: (s: string) => string, ctx: Ctx): string | undefined {
  if (!value) return undefined;
  if (fits(value)) return value;
  ctx.warn('agenda.ics.warn.truncated', { title, field });
  return cut(value);
}

function cutBytes(s: string, max: number): string {
  let out = s;
  while (Buffer.byteLength(out, 'utf8') > max) out = out.slice(0, Math.floor(out.length * 0.9));
  return out;
}

function texts(c: IcsComponent, ctx: Ctx): { title: string; location?: string; notes?: string } {
  const raw = (textOf(c, 'SUMMARY') ?? '').trim() || '(untitled)';
  const title = raw.length > MAX_TITLE ? raw.slice(0, MAX_TITLE) : raw;
  return {
    title,
    location: clip(title, 'LOCATION', textOf(c, 'LOCATION')?.trim(), (s) => s.length <= MAX_LOCATION, (s) => s.slice(0, MAX_LOCATION), ctx),
    notes: clip(title, 'DESCRIPTION', textOf(c, 'DESCRIPTION')?.trim(), (s) => Buffer.byteLength(s) <= MAX_NOTES_BYTES, (s) => cutBytes(s, MAX_NOTES_BYTES), ctx),
  };
}

/** Cortex's own marker, or a to-do with no date at all. */
function isMemoEntry(c: IcsComponent): boolean {
  if (textOf(c, 'X-CORTEX-KIND')?.trim().toLowerCase() === 'memo') return true;
  return c.name === 'VTODO' && !prop(c, 'DUE') && !prop(c, 'DTSTART');
}

function kindOf(c: IcsComponent): AgendaTimedKind {
  const declared = textOf(c, 'X-CORTEX-KIND')?.trim().toLowerCase();
  if (declared === 'event' || declared === 'deadline' || declared === 'milestone') return declared;
  return c.name === 'VTODO' ? 'deadline' : 'event';
}

function statusOf(c: IcsComponent): AgendaStatus {
  const cortex = textOf(c, 'X-CORTEX-STATUS')?.trim().toLowerCase();
  const status = textOf(c, 'STATUS')?.trim().toUpperCase();
  return cortex === 'done' || (c.name === 'VTODO' && status === 'COMPLETED') ? 'done' : 'open';
}

/** UTC instants from a Cortex export read in the zone the item had (X-CORTEX-TZID). */
function zoneHint(c: IcsComponent, t: IcsTime | null): IcsTime | null {
  const tz = textOf(c, 'X-CORTEX-TZID')?.trim();
  if (!t || t.allDay || !tz || !isValidTimeZone(tz)) return t;
  return { ...t, wall: formatWall(epochToWall(t.epoch, tz)), timeZone: tz };
}

function startOf(c: IcsComponent, ctx: Ctx): IcsTime | null {
  const tz = ctx.opts.defaultTimezone;
  return zoneHint(c, c.name === 'VTODO' ? (readTime(c, 'DUE', tz) ?? readTime(c, 'DTSTART', tz)) : readTime(c, 'DTSTART', tz));
}

/** An event's end in the item's zone and form; all-day DTEND is exclusive. None when not after start. */
function endOf(c: IcsComponent, start: IcsTime, ctx: Ctx): string | undefined {
  const dtend = readTime(c, 'DTEND', ctx.opts.defaultTimezone);
  const duration = prop(c, 'DURATION');
  const minutes = duration ? durationMinutes(duration.value) : null;
  let end: string | undefined;
  if (dtend) end = wallIn(dtend, start.timeZone, start.allDay);
  else if (minutes !== null) end = start.allDay ? addDays(start.wall, Math.round(minutes / 1440)) : formatWall(epochToWall(start.epoch + minutes * 60_000, start.timeZone));
  if (!end) return undefined;
  if (start.allDay) end = addDays(end, -1);
  return end > start.wall ? end : undefined;
}

function repeatOf(c: IcsComponent, title: string, start: IcsTime, ctx: Ctx): AgendaRepeat | undefined {
  const rrule = prop(c, 'RRULE');
  if (!rrule) return undefined;
  const result = readRrule(rrule.value, start.timeZone);
  if (result.unsupported) ctx.warn('agenda.ics.warn.rrule', { title, rule: result.unsupported });
  return result.repeat;
}

function alarmsOf(c: IcsComponent, title: string, start: IcsTime, ctx: Ctx): number[] | null {
  const anchor = timingOf({ allDay: start.allDay, timezone: start.timeZone }, start.wall).anchorAt;
  const { reminders, ignored } = readAlarms(c, anchor, start.allDay, start.timeZone);
  if (ignored) ctx.warn('agenda.ics.warn.alarm', { title });
  return reminders;
}

function projectHint(c: IcsComponent): Pick<IcsDraftBase, 'projectHint'> {
  const hint = textOf(c, 'X-CORTEX-PROJECT')?.trim();
  return hint ? { projectHint: hint } : {};
}

function memoDraftOf(c: IcsComponent, uid: string, ctx: Ctx): IcsMemoDraft {
  const { title, notes } = texts(c, ctx);
  const status = statusOf(c);
  const completed = status === 'done' ? readTime(c, 'COMPLETED', ctx.opts.defaultTimezone) : null;
  return {
    icsUid: uid, kind: 'memo', title, ...(notes ? { notes } : {}), status,
    ...(completed ? { completedAt: completed.epoch } : {}), ...projectHint(c),
  };
}

function draftOf(c: IcsComponent, uid: string, ctx: Ctx): IcsDraft | null {
  if (isMemoEntry(c)) return memoDraftOf(c, uid, ctx);
  const start = startOf(c, ctx);
  if (!start) {
    ctx.warn('agenda.ics.warn.noStart', { uid });
    return null;
  }
  const text = texts(c, ctx);
  if (start.unknownTzid) ctx.warn('agenda.ics.warn.tzid', { title: text.title, tzid: start.unknownTzid, tz: start.timeZone });
  const kind = kindOf(c);
  const end = kind === 'event' ? endOf(c, start, ctx) : undefined;
  const repeat = repeatOf(c, text.title, start, ctx);
  const exdates = repeat ? readTimes(c, 'EXDATE', ctx.opts.defaultTimezone).map((x) => datePart(wallIn(x, start.timeZone, start.allDay))) : [];
  return {
    icsUid: uid, kind, ...text, allDay: start.allDay, start: start.wall, ...(end ? { end } : {}),
    timezone: start.timeZone, reminders: alarmsOf(c, text.title, start, ctx),
    ...(repeat ? { repeat } : {}), status: statusOf(c), exdates: [...new Set(exdates)].sort(), overrides: {},
    ...projectHint(c),
  };
}

/** Fold one RECURRENCE-ID entry into its series as an override or exdate. */
function applyException(draft: IcsTimedDraft, c: IcsComponent, ctx: Ctx): void {
  const rid = readTime(c, 'RECURRENCE-ID', ctx.opts.defaultTimezone);
  if (!rid) return;
  const date = datePart(wallIn(rid, draft.timezone, draft.allDay));
  if (textOf(c, 'STATUS')?.trim().toUpperCase() === 'CANCELLED') {
    draft.exdates = [...new Set([...draft.exdates, date])].sort();
    return;
  }
  const o: AgendaOverride = {};
  const start = startOf(c, ctx);
  if (start) o.start = wallIn(start, draft.timezone, draft.allDay);
  const end = start && draft.kind === 'event' ? endOf(c, { ...start, wall: o.start!, timeZone: draft.timezone, allDay: draft.allDay }, ctx) : undefined;
  if (end) o.end = end;
  const text = texts(c, ctx);
  if (text.title !== draft.title) o.title = text.title;
  if (text.location && text.location !== draft.location) o.location = text.location;
  if (text.notes && text.notes !== draft.notes) o.notes = text.notes;
  if (statusOf(c) === 'done') o.status = 'done';
  draft.overrides[date] = o;
}

/** Past-only check: a single item whose end passed, a terminating series whose last one did, or a
 *  done memo. */
function isPast(d: IcsDraft, now: number): boolean {
  if (d.kind === 'memo') return d.status === 'done';
  const shape = { ...d, reminders: [], exdates: d.exdates, overrides: d.overrides };
  const last = d.repeat ? lastSeriesDate(shape) : datePart(d.start);
  if (last === null) return false;
  const occ = occurrenceOn(shape, last);
  return Math.max(occ.endAt ?? occ.startAt, occ.dueAt) < now;
}

function groupByUid(entries: IcsComponent[]): Map<string, { master?: IcsComponent; exceptions: IcsComponent[] }> {
  const groups = new Map<string, { master?: IcsComponent; exceptions: IcsComponent[] }>();
  for (const c of entries) {
    const uid = textOf(c, 'UID')?.trim() || `nouid:${prop(c, 'DTSTART')?.value ?? prop(c, 'DUE')?.value ?? ''}:${textOf(c, 'SUMMARY') ?? ''}`;
    const group = groups.get(uid) ?? { exceptions: [] };
    if (prop(c, 'RECURRENCE-ID')) group.exceptions.push(c);
    else group.master ??= c;
    groups.set(uid, group);
  }
  return groups;
}

function draftGroup(uid: string, group: { master?: IcsComponent; exceptions: IcsComponent[] }, ctx: Ctx): IcsDraft[] {
  if (!group.master) {
    return group.exceptions.flatMap((c, i) => {
      ctx.warn('agenda.ics.warn.orphan', { title: textOf(c, 'SUMMARY') ?? uid });
      const d = draftOf(c, i === 0 ? uid : `${uid}#${i}`, ctx);
      return d ? [d] : [];
    });
  }
  const draft = draftOf(group.master, uid, ctx);
  if (!draft) return [];
  if (draft.kind !== 'memo' && draft.repeat) for (const c of group.exceptions) applyException(draft, c, ctx);
  return [draft];
}

export function parseIcs(text: string, opts: IcsParseOptions): IcsParseResult {
  if (Buffer.byteLength(text, 'utf8') > MAX_ICS_BYTES) throw invalid('agenda.ics.err.tooLarge');
  const groups = groupByUid(findAll(parseComponents(text), ENTRY_TYPES));
  if (groups.size > MAX_ICS_ITEMS) throw invalid('agenda.ics.err.tooMany', { max: MAX_ICS_ITEMS });
  const warnings: string[] = [];
  const ctx: Ctx = { opts, warn: (key, params) => warnings.push(t(key, params)) };
  const all = [...groups].flatMap(([uid, group]) => draftGroup(uid, group, ctx));
  const drafts = opts.onlyFuture ? all.filter((d) => !isPast(d, opts.now)) : all;
  return { drafts, total: groups.size, dropped: Math.max(0, groups.size - drafts.length), warnings };
}
