// Wall-clock math in an IANA time zone with nothing but Intl: epoch → the date and clock a zone
// shows, and a zone's wall clock → epoch. One cached formatter per zone, so a month of items costs
// one formatter construction rather than one per item.

export interface ZonedParts {
  year: number;
  month: number;   // 1..12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sun..6=Sat
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** The zone this device runs in; 'UTC' when the runtime does not say. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function isTimeZone(value: string): boolean {
  if (!value) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/** Every IANA zone the runtime knows, with UTC; empty when the runtime cannot list them. */
export function allTimeZones(): string[] {
  const list = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  return list.includes('UTC') ? list : ['UTC', ...list];
}

function numberParts(epoch: number, timeZone: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(epoch))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return out;
}

export function zonedParts(epoch: number, timeZone: string): ZonedParts {
  const p = numberParts(epoch, timeZone);
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, weekday };
}

/** Offset of `timeZone` from UTC at `epoch`, in ms (east positive). */
export function zoneOffset(epoch: number, timeZone: string): number {
  const p = numberParts(epoch, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

/** Whether two zones read the same offset at `epoch`. */
export function zonedOffsetEqual(epoch: number, a: string, b: string): boolean {
  return zoneOffset(epoch, a) === zoneOffset(epoch, b);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function dateKey(parts: Pick<ZonedParts, 'year' | 'month' | 'day'>): string {
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

export function clockKey(parts: Pick<ZonedParts, 'hour' | 'minute'>): string {
  return `${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** 'YYYY-MM-DD' of `epoch` in `timeZone`. */
export function zonedDateKey(epoch: number, timeZone: string): string {
  return dateKey(zonedParts(epoch, timeZone));
}

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_RE = /^(\d{2}):(\d{2})$/;

export function parseDateKey(value: string): { year: number; month: number; day: number } | null {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  const real = probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
  return real ? { year, month, day } : null;
}

export function parseClock(value: string): { hour: number; minute: number } | null {
  const m = CLOCK_RE.exec(value);
  if (!m) return null;
  const [hour, minute] = [Number(m[1]), Number(m[2])];
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

/**
 * Epoch of a wall-clock date and time in `timeZone`. A time skipped by a DST jump moves forward by
 * the jump; an ambiguous time (the repeated hour) resolves to its first instance.
 */
export function zonedToEpoch(date: string, clock: string, timeZone: string): number {
  const d = parseDateKey(date);
  const c = parseClock(clock);
  if (!d || !c) return Number.NaN;
  const guess = Date.UTC(d.year, d.month - 1, d.day, c.hour, c.minute);
  // The offsets a day either side bracket any transition near the guess (zones change at most once
  // a day). A candidate is real when the zone shows that offset at it: two real ones are the
  // repeated hour, none is the skipped hour, which the earlier offset carries past the jump.
  const before = zoneOffset(guess - DAY_MS, timeZone);
  const after = zoneOffset(guess + DAY_MS, timeZone);
  const real = [guess - before, guess - after].filter((t, i) => zoneOffset(t, timeZone) === (i ? after : before));
  return real.length ? Math.min(...real) : guess - before;
}

/** Shift a 'YYYY-MM-DD' by whole days (calendar math, no zone). */
export function addDays(date: string, days: number): string {
  const d = parseDateKey(date);
  if (!d) return date;
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return dateKey({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/** Weekday (0=Sun) of a 'YYYY-MM-DD'. */
export function weekdayOf(date: string): number {
  const d = parseDateKey(date);
  return d ? new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay() : 0;
}
