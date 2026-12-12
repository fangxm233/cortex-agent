import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { clockKey, parseDateKey, zonedDateKey, zonedParts } from '@/lib/zoned-time';
import type { AgendaReminderFired } from './agenda-types';
import { daysBetween, zoneShortName } from './agenda-vm';

// A fired reminder as the words a toast or OS notification shows, and the guards around it: the
// bus payload is checked before use, and a reminder seen once (live, or again in a catch-up
// fetch) is shown once.

/** Catch-up only replays reminders this recent; older ones would arrive as noise. */
export const CATCH_UP_WINDOW_MS = 10 * 60_000;

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** The reminder a live `agenda.reminder` payload carries, or null when it is malformed. */
export function parseReminder(payload: unknown): AgendaReminderFired | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const ok = isString(p.id) && isString(p.itemId) && isString(p.title) && isString(p.start)
    && typeof p.anchorAt === 'number' && typeof p.minutesBefore === 'number';
  return ok ? (p as unknown as AgendaReminderFired) : null;
}

const SPAN_UNITS: [number, keyof Vocab, keyof Vocab][] = [
  [1440, 'agSpanDay', 'agSpanDays'], [60, 'agSpanHour', 'agSpanHours'], [1, 'agSpanMin', 'agSpanMin'],
];

/** `15 min` · `2 hours` · `3 days` / `15 分钟` · `3 天`: the lead in its largest whole unit. */
function leadSpan(minutes: number, L: Vocab): string {
  const [size, one, many] = SPAN_UNITS.find(([unit]) => minutes % unit === 0) ?? SPAN_UNITS[2];
  const n = minutes / size;
  return fmt(L[n === 1 ? one : many], { n });
}

function monthDay(date: string, L: Vocab): string {
  const d = parseDateKey(date);
  return d ? fmt(L.timeMonthDay, { month: L.timeMonths.split(',')[d.month - 1], day: d.day }) : date;
}

/** The item's clock for the reader: HH:MM in the display zone, with the item's own appended when
 *  they differ; a day or more ahead, the date leads it. */
function clockText(fired: AgendaReminderFired, displayZone: string, L: Vocab, dated: boolean): string {
  const local = clockKey(zonedParts(fired.anchorAt, displayZone));
  const own = fired.start.split('T')[1];
  const clock = own === local ? local : `${local} (${own} ${zoneShortName(fired.timezone, L)})`;
  return dated ? `${monthDay(zonedDateKey(fired.anchorAt, displayZone), L)} ${clock}` : clock;
}

/** An all-day item: today, tomorrow, or how many days off with its date (a task: due then). */
function allDayParts(fired: AgendaReminderFired, displayZone: string, L: Vocab): string[] {
  const days = daysBetween(zonedDateKey(fired.firedAt, displayZone), fired.start);
  const task = fired.kind === 'task';
  if (days <= 0) return [task ? L.agDueToday : L.timeToday];
  if (days === 1) return [task ? L.agDueTomorrow : L.agTomorrow];
  const span = leadSpan(days * 1440, L);
  return [fired.kind === 'task' ? fmt(L.agTaskDueIn, { span }) : fmt(L.agEventInDays, { span }), monthDay(fired.start, L)];
}

/** What comes before the location: `15 分钟后 · 10:00`, `还有 3 天 · 12月20日 10:00`, `现在 · 10:00`,
 *  `还有 1 天截止 · 12月14日 23:59`, `现在截止`; an all-day item by its date. */
function whenParts(fired: AgendaReminderFired, displayZone: string, L: Vocab): string[] {
  if (!fired.start.includes('T')) return allDayParts(fired, displayZone, L);
  const soon = fired.minutesBefore > 0;
  const dated = fired.minutesBefore >= 1440;
  const clock = clockText(fired, displayZone, L, dated);
  const span = leadSpan(fired.minutesBefore, L);
  if (fired.kind === 'task') return soon ? [fmt(L.agTaskDueIn, { span }), clock] : [L.agDueNow];
  if (!soon) return [L.agNow, clock];
  return [fmt(dated ? L.agEventInDays : L.agEventIn, { span }), clock];
}

export interface ReminderMessage {
  title: string;
  body: string;
}

export function reminderMessage(fired: AgendaReminderFired, displayZone: string, L: Vocab): ReminderMessage {
  const parts = whenParts(fired, displayZone, L);
  if (fired.location) parts.push(fired.location);
  return { title: fired.title, body: parts.join(' · ') };
}

/** Remembers the reminder ids already shown; bounded so a long-lived page does not grow it forever. */
export function createReminderLedger(limit = 200) {
  const seen = new Set<string>();
  return {
    /** True the first time an id is offered. */
    admit(id: string): boolean {
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > limit) seen.delete(seen.values().next().value as string);
      return true;
    },
  };
}

/** The catch-up reminders worth showing: fired after `since`, recent, not yet shown. */
export function catchUpReminders(list: AgendaReminderFired[], since: number, now: number): AgendaReminderFired[] {
  return list.filter((fired) => fired.firedAt > since && now - fired.firedAt <= CATCH_UP_WINDOW_MS);
}
