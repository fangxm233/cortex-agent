import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import { parseDateKey, weekdayOf } from '@/lib/zoned-time';
import type { AgendaFreq, AgendaRepeat } from './agenda-types';

// The editor's two rule rows: repeat (a preset menu — every day, every <weekday>, workdays, every
// month on the day, every year — with "custom" opening the full fields) and reminders (offsets
// shown as chips, added from a preset list or a custom amount).

// ── Repeat ──────────────────────────────────────────────────────────────────

export type RepeatPreset = 'none' | 'daily' | 'weekly' | 'workdays' | 'monthly' | 'yearly' | 'custom';
export type RepeatEnd = 'never' | 'until' | 'count';

/** The menu, in order. */
export const REPEAT_PRESETS: RepeatPreset[] = ['none', 'daily', 'weekly', 'workdays', 'monthly', 'yearly', 'custom'];
export const REPEAT_ENDS: RepeatEnd[] = ['never', 'until', 'count'];
export const REPEAT_UNITS: AgendaFreq[] = ['daily', 'weekly', 'monthly', 'yearly'];
export const WORKDAYS = [1, 2, 3, 4, 5];
export const MAX_REPEAT = 999;

export interface RepeatForm {
  preset: RepeatPreset;
  interval: number;
  unit: AgendaFreq;
  weekdays: number[];
  end: RepeatEnd;
  until: string;
  count: number;
}

export function defaultRepeatForm(startDate: string): RepeatForm {
  const weekday = parseDateKey(startDate) ? weekdayOf(startDate) : 1;
  return { preset: 'none', interval: 1, unit: 'weekly', weekdays: [weekday], end: 'never', until: '', count: 10 };
}

function sameDays(a: number[], b: number[]): boolean {
  return a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
}

/** The preset a saved rule reads as; anything the menu cannot say is custom. */
function presetOf(repeat: AgendaRepeat, startDate: string): RepeatPreset {
  if (repeat.interval > 1) return 'custom';
  if (repeat.freq !== 'weekly') return repeat.freq;
  const days = repeat.weekdays?.length ? repeat.weekdays : [weekdayOf(startDate)];
  if (sameDays(days, WORKDAYS)) return 'workdays';
  return sameDays(days, [weekdayOf(startDate)]) ? 'weekly' : 'custom';
}

export function repeatFormFrom(repeat: AgendaRepeat | undefined, startDate: string): RepeatForm {
  const base = defaultRepeatForm(startDate);
  if (!repeat) return base;
  return {
    ...base,
    preset: presetOf(repeat, startDate),
    interval: repeat.interval,
    unit: repeat.freq,
    weekdays: repeat.weekdays?.length ? [...repeat.weekdays].sort() : base.weekdays,
    end: repeat.until ? 'until' : repeat.count ? 'count' : 'never',
    until: repeat.until ?? '',
    count: repeat.count ?? base.count,
  };
}

/** Picking from the menu: a preset sets its own weekdays (the start's, or Monday to Friday); custom
 *  opens the fields on what the rule was. */
export function pickRepeat(repeat: RepeatForm, preset: RepeatPreset, startDate: string): RepeatForm {
  const weekday = parseDateKey(startDate) ? weekdayOf(startDate) : repeat.weekdays[0] ?? 1;
  if (preset === 'weekly') return { ...repeat, preset, weekdays: [weekday] };
  if (preset === 'workdays') return { ...repeat, preset, weekdays: [...WORKDAYS] };
  if (preset === 'custom') return { ...repeat, preset, unit: repeatFreq(repeat), interval: Math.max(1, repeat.interval) };
  return { ...repeat, preset };
}

export function toggleWeekday(repeat: RepeatForm, day: number): RepeatForm {
  const has = repeat.weekdays.includes(day);
  const weekdays = has ? repeat.weekdays.filter((d) => d !== day) : [...repeat.weekdays, day];
  return { ...repeat, weekdays: weekdays.sort() };
}

export function repeatFreq(r: RepeatForm): AgendaFreq {
  if (r.preset === 'custom' || r.preset === 'none') return r.unit;
  return r.preset === 'workdays' ? 'weekly' : r.preset;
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

function inRange(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_REPEAT;
}

export type RepeatError = 'interval' | 'weekdays' | 'until' | 'count';

export function repeatErrors(r: RepeatForm, startDate: string): RepeatError[] {
  if (r.preset === 'none') return [];
  const errors: RepeatError[] = [];
  if (r.preset === 'custom' && !inRange(r.interval)) errors.push('interval');
  if (repeatFreq(r) === 'weekly' && r.weekdays.length === 0) errors.push('weekdays');
  if (r.end === 'until' && (!parseDateKey(r.until) || r.until < startDate)) errors.push('until');
  if (r.end === 'count' && !inRange(r.count)) errors.push('count');
  return errors;
}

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
  const weekdays = repeat.weekdays?.length ? repeat.weekdays : [weekdayOf(startDate)];
  if (repeat.freq === 'weekly' && n === 1 && sameDays(weekdays, WORKDAYS)) return L.agRuleWorkdays;
  const days = weekdayList(weekdays, L);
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

/** A menu row: `Every Monday`, `Workdays`, `Every month on day 14` for the item's start date. */
export function repeatPresetLabel(preset: RepeatPreset, startDate: string, L: Vocab): string {
  if (preset === 'none') return L.agRepeatNone;
  if (preset === 'custom') return L.agRepeatCustom;
  const rule = repeatFromForm(pickRepeat({ ...defaultRepeatForm(startDate), end: 'never' }, preset, startDate));
  return repeatSummary(rule, startDate, L);
}

// ── Reminders ───────────────────────────────────────────────────────────────

/** What the ＋ menu offers, minus those already set. */
export const REMINDER_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
export const MAX_REMINDERS = 8;
export const MAX_REMINDER_MINUTES = 86_400;

export type ReminderUnit = 'm' | 'h' | 'd' | 'w';
export const REMINDER_UNITS: ReminderUnit[] = ['m', 'h', 'd', 'w'];
const UNIT_MINUTES: Record<ReminderUnit, number> = { m: 1, h: 60, d: 1440, w: 10080 };
const UNIT_ONE = { m: 'agUnitMinute', h: 'agUnitHour', d: 'agUnitDay', w: 'agUnitWeek' } as const;
const UNIT_MANY = { m: 'agUnitMinutes', h: 'agUnitHours', d: 'agUnitDays', w: 'agUnitWeeks' } as const;

export function addReminder(list: number[], minutes: number): number[] {
  return list.includes(minutes) ? list : [...list, minutes].sort((a, b) => a - b);
}

export function removeReminder(list: number[], minutes: number): number[] {
  return list.filter((m) => m !== minutes);
}

/** Minutes for a custom amount, or null when it is not a whole positive amount within 60 days. */
export function customReminder(amount: number, unit: ReminderUnit): number | null {
  const minutes = amount * UNIT_MINUTES[unit];
  return Number.isInteger(amount) && amount > 0 && minutes <= MAX_REMINDER_MINUTES ? minutes : null;
}

function largestUnit(minutes: number): ReminderUnit {
  return [...REMINDER_UNITS].reverse().find((unit) => minutes % UNIT_MINUTES[unit] === 0) ?? 'm';
}

/** `At time` · `15 minutes before` · `1 day before` / `准时` · `提前 15 分钟`. */
export function reminderLabel(minutes: number, L: Vocab): string {
  if (minutes === 0) return L.agRemindAtTime;
  const unit = largestUnit(minutes);
  const n = minutes / UNIT_MINUTES[unit];
  return fmt(L.agRemindBefore, { n, unit: L[n === 1 ? UNIT_ONE[unit] : UNIT_MANY[unit]] });
}

export function unitName(unit: ReminderUnit, L: Vocab): string {
  return L[UNIT_MANY[unit]];
}
