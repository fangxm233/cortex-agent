// Wall-clock time in an IANA zone ⇄ epoch ms, with nothing but Intl. Agenda items store the wall
// clock the user meant ("14:00 in Denver") and derive instants from it, so a weekly 10:00 meeting
// stays at 10:00 across a DST change.

export interface WallTime {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  /** Parsed from 'YYYY-MM-DD' alone. */
  dateOnly: boolean;
}

export interface ZonedWall extends WallTime {
  /** 0=Sun..6=Sat of the local date. */
  weekday: number;
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
const DAY_MS = 86_400_000;

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function isValidDate(y: number, m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

/** 'YYYY-MM-DDTHH:mm' or 'YYYY-MM-DD'; null when malformed or not a real date/time. */
export function parseWall(text: string): WallTime | null {
  const match = WALL_RE.exec(text);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const dateOnly = match[4] === undefined;
  const hh = dateOnly ? 0 : Number(match[4]);
  const mm = dateOnly ? 0 : Number(match[5]);
  if (!isValidDate(y, m, d) || hh > 23 || mm > 59) return null;
  return { y, m, d, hh, mm, dateOnly };
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function formatDate(w: Pick<WallTime, 'y' | 'm' | 'd'>): string {
  return `${pad(w.y, 4)}-${pad(w.m)}-${pad(w.d)}`;
}

export function formatWall(w: WallTime): string {
  return w.dateOnly ? formatDate(w) : `${formatDate(w)}T${pad(w.hh)}:${pad(w.mm)}`;
}

/** 'YYYY-MM-DD' of a wall string (either form). */
export function datePart(text: string): string {
  return text.slice(0, 10);
}

/** 'HH:mm' of a wall string; '00:00' for a date. */
export function timePart(text: string): string {
  return text.length > 10 ? text.slice(11, 16) : '00:00';
}

/** Days since the epoch for a civil date; differences count calendar days. */
export function dayNumber(date: string): number {
  const w = parseWall(date)!;
  return Date.UTC(w.y, w.m - 1, w.d) / DAY_MS;
}

export function dateFromDayNumber(n: number): string {
  const t = new Date(n * DAY_MS);
  return formatDate({ y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() });
}

export function addDays(date: string, days: number): string {
  return dateFromDayNumber(dayNumber(date) + days);
}

/** 0=Sun..6=Sat. */
export function weekdayOf(date: string): number {
  return new Date(dayNumber(date) * DAY_MS).getUTCDay();
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

interface LocalParts { y: number; m: number; d: number; hh: number; mm: number; ss: number; weekday: number }

function localParts(epochMs: number, timeZone: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(epochMs))) out[p.type] = p.value;
  return {
    y: Number(out.year), m: Number(out.month), d: Number(out.day),
    hh: Number(out.hour) % 24, mm: Number(out.minute), ss: Number(out.second), weekday: WEEKDAYS[out.weekday] ?? 0,
  };
}

/** Zone offset (local − UTC) in ms at an instant. */
function offsetAt(epochMs: number, timeZone: string): number {
  const p = localParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * The instant a wall time names in a zone. A time skipped by a spring-forward gap is read with the
 * offset in force before the gap, which lands it the gap's length later (02:30 → 03:30); a time a
 * fall-back repeats resolves to its earlier instant.
 */
export function zonedToEpoch(w: WallTime, timeZone: string): number {
  const naive = Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm);
  const before = offsetAt(naive - DAY_MS, timeZone);
  const after = offsetAt(naive + DAY_MS, timeZone);
  // A candidate is right when the zone really is at the offset it was computed with.
  const valid = [naive - before, naive - after].filter((t) => offsetAt(t, timeZone) === naive - t);
  if (valid.length === 0) return naive - before;
  return Math.min(...valid);
}

export function epochToWall(epochMs: number, timeZone: string): ZonedWall {
  const p = localParts(epochMs, timeZone);
  return { y: p.y, m: p.m, d: p.d, hh: p.hh, mm: p.mm, dateOnly: false, weekday: p.weekday };
}

/** Convenience: wall string (either form) → epoch; a date reads as 00:00. */
export function wallToEpoch(text: string, timeZone: string): number {
  const w = parseWall(text);
  if (!w) throw new Error(`invalid wall time: ${text}`);
  return zonedToEpoch(w, timeZone);
}

/** Today's date in a zone. */
export function todayIn(epochMs: number, timeZone: string): string {
  return formatDate(epochToWall(epochMs, timeZone));
}
