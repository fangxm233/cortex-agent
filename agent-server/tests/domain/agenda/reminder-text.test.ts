import { afterEach, describe, expect, test } from 'vitest';
import { setLocale } from '../../../src/core/i18n.js';
import { reminderText, type ReminderTextInput } from '../../../src/domain/agenda/agenda-text.js';

const DENVER = 'America/Denver';
const AOE = 'Etc/GMT+12';

afterEach(() => setLocale('en'));

/** A reminder `minutesBefore` its anchor; the text shows the time in Denver. */
function text(over: Partial<ReminderTextInput> & Pick<ReminderTextInput, 'kind' | 'start' | 'anchorAt'>, minutesBefore: number): string {
  return reminderText({ itemId: 'ag_rt000001', occurrence: over.start.slice(0, 10), title: 'Group sync', timezone: DENVER, minutesBefore, ...over }, DENVER);
}

const timedEvent = { kind: 'event' as const, start: '2026-12-14T10:00', anchorAt: Date.parse('2026-12-14T17:00:00Z') };
const allDayEvent = { kind: 'event' as const, start: '2026-12-20', anchorAt: Date.parse('2026-12-20T16:00:00Z') };
// 23:59 AoE is 04:59 the next morning in Denver.
const aoeTask = { kind: 'task' as const, start: '2026-12-14T23:59', timezone: AOE, anchorAt: Date.parse('2026-12-15T11:59:00Z') };
const allDayTask = { kind: 'task' as const, start: '2026-12-20', anchorAt: Date.parse('2026-12-20T16:00:00Z') };

describe('event reminders read neutrally', () => {
  test('en: under a day, a day or more, now', () => {
    expect(text(timedEvent, 15)).toBe('[Agenda reminder] Group sync: In 15 minutes · 10:00. Item ag_rt000001@2026-12-14.');
    expect(text(timedEvent, 3 * 1440)).toBe('[Agenda reminder] Group sync: In 3 days · Dec 14 10:00. Item ag_rt000001@2026-12-14.');
    expect(text(timedEvent, 0)).toBe('[Agenda reminder] Group sync: Now · 10:00. Item ag_rt000001@2026-12-14.');
  });

  test('all day: today, tomorrow, in N days (the anchor is 09:00)', () => {
    expect([0, 120, 600, 1440, 3 * 1440].map((m) => text(allDayEvent, m).split(': ')[1])).toEqual([
      'Today. Item ag_rt000001@2026-12-20.', 'Today. Item ag_rt000001@2026-12-20.', 'Tomorrow. Item ag_rt000001@2026-12-20.',
      'Tomorrow. Item ag_rt000001@2026-12-20.', 'In 3 days · Dec 20. Item ag_rt000001@2026-12-20.',
    ]);
  });

  test('zh', () => {
    setLocale('zh');
    expect(text(timedEvent, 15)).toBe('[日程提醒] Group sync：15 分钟后 · 10:00。条目 ag_rt000001@2026-12-14。');
    expect(text(timedEvent, 3 * 1440)).toBe('[日程提醒] Group sync：还有 3 天 · 12月14日 10:00。条目 ag_rt000001@2026-12-14。');
    expect(text(timedEvent, 0)).toBe('[日程提醒] Group sync：现在 · 10:00。条目 ag_rt000001@2026-12-14。');
    expect([0, 1440, 3 * 1440].map((m) => text(allDayEvent, m).split('：')[1].split('。')[0])).toEqual(['今天', '明天', '还有 3 天 · 12月20日']);
  });
});

describe('task reminders read as due', () => {
  test('en, in the agenda zone with the item zone after it', () => {
    expect(text(aoeTask, 1440)).toBe('[Agenda reminder] Group sync: Due in 1 day · Dec 15 04:59 (Dec 14 23:59 AoE). Item ag_rt000001@2026-12-14.');
    expect(text(aoeTask, 120)).toBe('[Agenda reminder] Group sync: Due in 2 hours · 04:59 (23:59 AoE). Item ag_rt000001@2026-12-14.');
    expect(text(aoeTask, 0)).toBe('[Agenda reminder] Group sync: Due now. Item ag_rt000001@2026-12-14.');
    expect([0, 1440, 2 * 1440].map((m) => text(allDayTask, m).split(': ')[1].split('.')[0])).toEqual(['Due today', 'Due tomorrow', 'Due in 2 days · Dec 20']);
  });

  test('zh', () => {
    setLocale('zh');
    expect(text(aoeTask, 1440)).toBe('[日程提醒] Group sync：还有 1 天截止 · 12月15日 04:59（12月14日 23:59 AoE）。条目 ag_rt000001@2026-12-14。');
    expect(text(aoeTask, 0)).toBe('[日程提醒] Group sync：现在截止。条目 ag_rt000001@2026-12-14。');
    expect([0, 1440, 2 * 1440].map((m) => text(allDayTask, m).split('：')[1].split('。')[0])).toEqual(['今天截止', '明天截止', '还有 2 天截止 · 12月20日']);
  });
});

test('location and project follow the time', () => {
  expect(text({ ...timedEvent, location: 'Lab 3', projectId: 'nimbus' }, 30))
    .toBe('[Agenda reminder] Group sync: In 30 minutes · 10:00. Location: Lab 3. Project: nimbus. Item ag_rt000001@2026-12-14.');
});
