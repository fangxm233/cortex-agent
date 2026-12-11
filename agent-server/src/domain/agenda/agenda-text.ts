// Human-readable agenda text in the server locale: repeat rules, time left, reminder messages.

import { t } from '@core/i18n.js';
import type { AgendaKind, AgendaRepeat } from '@core/types/agenda.js';
import { datePart, parseWall, timePart, weekdayOf } from './zoned-time.js';

const AOE = 'Etc/GMT+12';

/** Short zone label: AoE and UTC by name, otherwise the IANA id. */
export function zoneLabel(timeZone: string): string {
  if (timeZone === AOE) return 'AoE';
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 'UTC';
  return timeZone;
}

/** 'YYYY-MM-DD HH:mm <zone>', or 'YYYY-MM-DD <zone>' for an all-day item. */
export function wallLabel(wall: string, timeZone: string): string {
  const time = wall.length > 10 ? ` ${timePart(wall)}` : '';
  return `${datePart(wall)}${time} ${zoneLabel(timeZone)}`;
}

function weekdayNames(days: number[]): string {
  const names = t('agenda.weekdays.short').split(',');
  // Monday first, the order the rule walks a week in.
  const sorted = [...new Set(days)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return sorted.map((d) => names[d]).join(t('agenda.list.sep'));
}

/** One rule's text: `<freq>` for an interval of 1, `<freq>N` otherwise. */
function phrase(freq: string, n: number, params: Record<string, string | number>): string {
  return n > 1 ? t(`agenda.repeat.${freq}N`, { n, ...params }) : t(`agenda.repeat.${freq}`, params);
}

const RULE_PARAMS: Record<AgendaRepeat['freq'], (r: AgendaRepeat, date: string) => Record<string, string | number>> = {
  daily: () => ({}),
  weekly: (r, date) => ({ days: weekdayNames(r.weekdays?.length ? r.weekdays : [weekdayOf(date)]) }),
  monthly: (_r, date) => ({ day: parseWall(date)!.d }),
  yearly: (_r, date) => {
    const s = parseWall(date)!;
    return { month: t('agenda.months.short').split(',')[s.m - 1], day: s.d };
  },
};

function ruleText(r: AgendaRepeat, start: string): string {
  const date = datePart(start);
  return phrase(r.freq, r.interval, RULE_PARAMS[r.freq](r, date));
}

/** "Every Mon, Wed", "每周一、三", with an until/count tail. */
export function repeatText(repeat: AgendaRepeat, start: string): string {
  const rule = ruleText(repeat, start);
  if (repeat.until) return t('agenda.repeat.until', { rule, date: repeat.until });
  if (repeat.count) return t('agenda.repeat.count', { rule, n: repeat.count });
  return rule;
}

function unit(name: 'minute' | 'hour' | 'day', n: number): string {
  return n === 1 ? t(`agenda.unit.${name}.one`) : t(`agenda.unit.${name}.other`, { n });
}

/** Whole minutes as its two largest units: "1 day 3 hours", "2 小时 15 分钟". */
export function minutesText(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts: string[] = [];
  if (days) parts.push(unit('day', days));
  if (hours) parts.push(unit('hour', hours));
  if (!days && mins) parts.push(unit('minute', mins));
  if (parts.length === 0) return unit('minute', 0);
  return parts.length === 1 ? parts[0] : t('agenda.unit.join', { a: parts[0], b: parts[1] });
}

export interface ReminderTextInput {
  itemId: string;
  occurrence: string;
  kind: AgendaKind;
  title: string;
  start: string;
  timezone: string;
  minutesBefore: number;
  location?: string;
  projectId?: string;
}

/** A milestone on an all-day date reads "today" when its 09:00 reminder arrives, not "now". */
function tenseOf(r: ReminderTextInput): 'future' | 'today' | 'now' {
  if (r.minutesBefore > 0) return 'future';
  return r.kind === 'milestone' && r.start.length === 10 ? 'today' : 'now';
}

/** The message an IM post and a woken agent read. Milestones use neutral wording ("In 3 days ·
 *  RSS results"), events "starts", deadlines "due". */
export function reminderText(r: ReminderTextInput): string {
  const when = wallLabel(r.start, r.timezone);
  const tense = tenseOf(r);
  let text = t(`agenda.reminder.${r.kind}.${tense}`, { title: r.title, when, left: minutesText(r.minutesBefore) });
  if (r.location) text += t('agenda.reminder.location', { location: r.location });
  if (r.projectId) text += t('agenda.reminder.project', { project: r.projectId });
  return text + t('agenda.reminder.item', { id: `${r.itemId}@${r.occurrence}` });
}
