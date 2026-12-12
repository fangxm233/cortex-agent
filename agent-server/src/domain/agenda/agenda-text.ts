// Human-readable agenda text in the server locale: repeat rules, time left, reminder messages.

import { t } from '@core/i18n.js';
import type { AgendaKind, AgendaRepeat } from '@core/types/agenda.js';
import { datePart, epochToWall, formatWall, parseWall, timePart, weekdayOf } from './zoned-time.js';

/** All-day items remind against 09:00 of their date. */
const ALL_DAY_ANCHOR_MINUTES = 9 * 60;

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
  /** The instant the reminder counts toward: the start, or 09:00 of an all-day date. */
  anchorAt: number;
  minutesBefore: number;
  location?: string;
  projectId?: string;
}

/** `Dec 20` · `12月20日` */
function dayLabel(date: string): string {
  const { m, d } = parseWall(date)!;
  return t('agenda.reminder.date', { month: t('agenda.months.short').split(',')[m - 1], m, d });
}

/** The time in the reader's zone, dated when it is a day or more away, with the item's own wall
 *  clock after it when that reads differently: `17:59 (23:59 AoE)`. */
function clockLabel(r: ReminderTextInput, displayZone: string, dated: boolean): string {
  const form = (wall: string) => (dated ? `${dayLabel(datePart(wall))} ${timePart(wall)}` : timePart(wall));
  const local = formatWall(epochToWall(r.anchorAt, displayZone));
  if (local === r.start) return form(local);
  return t('agenda.reminder.zoneTail', { at: form(local), own: form(r.start), zone: zoneLabel(r.timezone) });
}

/** Whole days from the reminder to an all-day date: its anchor is 09:00, so any reminder sent the
 *  day before counts one day. */
function daysAhead(minutesBefore: number): number {
  const minuteOfDate = ALL_DAY_ANCHOR_MINUTES - minutesBefore;
  return minuteOfDate >= 0 ? 0 : Math.ceil(-minuteOfDate / 1440);
}

function allDayPhrase(r: ReminderTextInput): string {
  const days = daysAhead(r.minutesBefore);
  if (days === 0) return t(`agenda.reminder.${r.kind}.today`);
  if (days === 1) return t(`agenda.reminder.${r.kind}.tomorrow`);
  return t(`agenda.reminder.${r.kind}.inDays`, { n: days, date: dayLabel(r.start) });
}

/** Events read neutrally ("In 15 minutes · 10:00", "Now · 10:00"), tasks as due ("Due in 1 day · …",
 *  "Due now"). */
function whenPhrase(r: ReminderTextInput, displayZone: string): string {
  if (r.start.length === 10) return allDayPhrase(r);
  if (r.minutesBefore <= 0) return t(`agenda.reminder.${r.kind}.now`, { at: clockLabel(r, displayZone, false) });
  const dated = r.minutesBefore >= 1440;
  return t(`agenda.reminder.${r.kind}.${dated ? 'days' : 'hours'}`, {
    left: minutesText(r.minutesBefore), at: clockLabel(r, displayZone, dated),
  });
}

/** The message an IM post and a woken agent read; times in `displayZone`, the agenda default zone. */
export function reminderText(r: ReminderTextInput, displayZone: string): string {
  let text = t('agenda.reminder.message', { title: r.title, when: whenPhrase(r, displayZone) });
  if (r.location) text += t('agenda.reminder.location', { location: r.location });
  if (r.projectId) text += t('agenda.reminder.project', { project: r.projectId });
  return text + t('agenda.reminder.item', { id: `${r.itemId}@${r.occurrence}` });
}
