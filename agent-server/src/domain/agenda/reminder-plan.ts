// One reminder pass as a pure function: which reminders are due at `now`, which go out and which
// are marked sent silently, and when the next one falls due. Bookkeeping is per occurrence and
// against the anchor it was computed for, so moving an item re-arms its reminders.

import type { AgendaFile, AgendaItem, AgendaReminderFired, AgendaReminderState, AgendaTimedItem } from '@core/types/agenda.js';
import { RECENT_FIRED_CAP } from '@store/agenda-repo.js';
import { isTimed } from './agenda-validate.js';
import { expand, type Occurrence } from './recurrence.js';

/** A reminder whose anchor passed less than this long ago still goes out (late, worded as "now"). */
export const CATCH_UP_MS = 10 * 60_000;
const MINUTE = 60_000;
const DAY = 86_400_000;

export interface FiredReminder {
  fired: AgendaReminderFired;
  item: AgendaTimedItem;
}

interface ItemPlan {
  state: Record<string, AgendaReminderState>;
  /** Occurrences examined with nothing sent against their current anchor. */
  reset: Set<string>;
  fired: FiredReminder[];
  nextDueAt: number | null;
}

export interface ReminderPlan {
  /** New bookkeeping by item id, only for items whose bookkeeping changed. */
  states: Map<string, Record<string, AgendaReminderState>>;
  fired: FiredReminder[];
  nextDueAt: number | null;
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  return b === null ? a : Math.min(a, b);
}

function firedRecord(item: AgendaTimedItem, occ: Occurrence, offset: number, now: number): AgendaReminderFired {
  return {
    id: `${item.id}@${occ.date}:${occ.anchorAt}:${offset}`,
    itemId: item.id, occurrence: occ.date, kind: item.kind, title: occ.title, timezone: item.timezone,
    start: occ.start, anchorAt: occ.anchorAt, firedAt: now,
    minutesBefore: Math.max(0, Math.ceil((occ.anchorAt - now) / MINUTE)),
    ...(occ.location ? { location: occ.location } : {}),
    ...(item.projectId ? { projectId: item.projectId } : {}),
  };
}

/** Occurrences whose anchor lies in [now − catch-up, now + largest offset + a day]. */
function candidates(item: AgendaTimedItem, now: number): Occurrence[] {
  if (item.reminders.length === 0 || (!item.repeat && item.status === 'done')) return [];
  const horizon = now + Math.max(...item.reminders) * MINUTE + DAY;
  return expand(item, now - CATCH_UP_MS - DAY, horizon)
    .filter((o) => o.status === 'open' && o.anchorAt >= now - CATCH_UP_MS && o.anchorAt <= horizon);
}

function planOccurrence(item: AgendaTimedItem, occ: Occurrence, now: number, plan: ItemPlan): void {
  const prev = item.reminderState[occ.date];
  const st: AgendaReminderState = prev && prev.anchorAt === occ.anchorAt ? { ...prev, fired: [...prev.fired] } : { anchorAt: occ.anchorAt, fired: [] };
  const pending = item.reminders.filter((o) => !st.fired.includes(o));
  const due = pending.filter((o) => occ.anchorAt - o * MINUTE <= now);
  for (const o of pending) if (!due.includes(o)) plan.nextDueAt = earliest(plan.nextDueAt, occ.anchorAt - o * MINUTE);
  if (due.length) {
    st.fired.push(...due);
    plan.fired.push({ item, fired: firedRecord(item, occ, Math.min(...due), now) });
  }
  // No entry means nothing sent yet; a stale entry for a moved anchor is dropped the same way.
  if (st.fired.length) plan.state[occ.date] = st;
  else plan.reset.add(occ.date);
}

function planItem(item: AgendaTimedItem, now: number): ItemPlan {
  const plan: ItemPlan = { state: {}, reset: new Set(), fired: [], nextDueAt: null };
  for (const occ of candidates(item, now)) planOccurrence(item, occ, now, plan);
  // Keep recent bookkeeping for occurrences outside the window (an anchor just past, a moved one).
  for (const [date, st] of Object.entries(item.reminderState)) {
    if (!(date in plan.state) && !plan.reset.has(date) && st.anchorAt >= now - DAY) plan.state[date] = st;
  }
  return plan;
}

/** Memos have no time and never remind. */
export function planReminders(items: AgendaItem[], now: number): ReminderPlan {
  const out: ReminderPlan = { states: new Map(), fired: [], nextDueAt: null };
  for (const item of items.filter(isTimed)) {
    const plan = planItem(item, now);
    out.fired.push(...plan.fired);
    out.nextDueAt = earliest(out.nextDueAt, plan.nextDueAt);
    if (JSON.stringify(plan.state) !== JSON.stringify(item.reminderState)) out.states.set(item.id, plan.state);
  }
  return out;
}

/** Write a plan's bookkeeping and sent reminders into the file. */
export function applyPlan(data: AgendaFile, plan: ReminderPlan): void {
  for (const item of data.items) {
    const state = plan.states.get(item.id);
    if (state) item.reminderState = state;
  }
  data.recentFired = [...data.recentFired, ...plan.fired.map((f) => f.fired)].slice(-RECENT_FIRED_CAP);
}
