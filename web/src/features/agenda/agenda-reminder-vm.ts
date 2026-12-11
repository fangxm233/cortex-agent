import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { formatSpanPrecise, type TimeLang } from '@/i18n/time-format';
import { clockKey, zonedParts } from '@/lib/zoned-time';
import type { AgendaReminderFired } from './agenda-types';
import { dateLabel, zoneShortName } from './agenda-vm';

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

/** Per kind: an event starts, a deadline is due, a milestone just comes (in 3d, now, or today when all day). */
function whenText(fired: AgendaReminderFired, L: Vocab, lang: TimeLang): string {
  const span = formatSpanPrecise(fired.minutesBefore * 60_000, lang);
  const soon = fired.minutesBefore > 0;
  if (fired.kind === 'deadline') return soon ? fmt(L.agDueIn, { span }) : L.agDueNow;
  if (fired.kind === 'milestone') {
    if (soon) return fmt(L.agMilestoneIn, { span });
    return fired.start.includes('T') ? L.agMilestoneNow : L.timeToday;
  }
  return soon ? fmt(L.agStartsIn, { span }) : L.agStartsNow;
}

/** The item's time as the reader's clock: the date for an all-day item, else HH:MM in the display
 *  zone, with the item's own zone appended when they differ. */
function timeText(fired: AgendaReminderFired, displayZone: string, L: Vocab): string {
  if (!fired.start.includes('T')) return dateLabel(fired.start, L);
  const local = clockKey(zonedParts(fired.anchorAt, displayZone));
  const own = fired.start.split('T')[1];
  return own === local ? local : `${local} (${own} ${zoneShortName(fired.timezone, L)})`;
}

export interface ReminderMessage {
  title: string;
  body: string;
}

export function reminderMessage(fired: AgendaReminderFired, displayZone: string, L: Vocab, lang: TimeLang): ReminderMessage {
  const parts = [whenText(fired, L, lang), timeText(fired, displayZone, L)];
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
