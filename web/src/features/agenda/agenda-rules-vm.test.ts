import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import {
  addReminder, customReminder, defaultRepeatForm, pickRepeat, reminderLabel, removeReminder, repeatFormFrom, repeatFromForm,
  repeatPresetLabel, repeatSummary,
} from './agenda-rules-vm';

const en = pickVocab('en');
const zh = pickVocab('zh');
const MONDAY = '2026-12-14';

describe('repeat presets', () => {
  it('names each menu row for the start date', () => {
    const labels = (['none', 'daily', 'weekly', 'workdays', 'monthly', 'yearly', 'custom'] as const).map((p) => repeatPresetLabel(p, MONDAY, zh));
    expect(labels).toEqual(['不重复', '每天', '每周一', '工作日（周一至周五）', '每月 14 日', '每年 12月14日', '自定义']);
    expect(repeatPresetLabel('weekly', MONDAY, en)).toBe('Every week on Mon');
  });

  it('maps presets to rules and reads rules back as presets', () => {
    const base = defaultRepeatForm(MONDAY);
    expect(repeatFromForm(pickRepeat(base, 'workdays', MONDAY))).toEqual({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5] });
    expect(repeatFromForm(pickRepeat({ ...base, weekdays: [3] }, 'weekly', MONDAY))).toEqual({ freq: 'weekly', interval: 1, weekdays: [1] });
    expect(repeatFromForm({ ...base, preset: 'custom', unit: 'monthly', interval: 2, end: 'until', until: '2027-06-30' }))
      .toEqual({ freq: 'monthly', interval: 2, until: '2027-06-30' });
    expect(repeatFromForm(base)).toBeNull();
    expect(repeatFormFrom({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5] }, MONDAY).preset).toBe('workdays');
    expect(repeatFormFrom({ freq: 'weekly', interval: 1, weekdays: [1] }, MONDAY).preset).toBe('weekly');
    expect(repeatFormFrom({ freq: 'weekly', interval: 1, weekdays: [1, 3] }, MONDAY).preset).toBe('custom');
    expect(repeatFormFrom({ freq: 'monthly', interval: 3 }, MONDAY)).toMatchObject({ preset: 'custom', unit: 'monthly', interval: 3 });
    expect(repeatFormFrom({ freq: 'daily', interval: 1, count: 5 }, MONDAY)).toMatchObject({ preset: 'daily', end: 'count', count: 5 });
  });

  it('summarises a rule and its end', () => {
    expect(repeatSummary({ freq: 'weekly', interval: 1, weekdays: [1, 3], until: '2026-12-31' }, '2026-12-07', en))
      .toBe('Every week on Mon, Wed · until Dec 31');
    expect(repeatSummary({ freq: 'weekly', interval: 1, weekdays: [1, 2, 3, 4, 5], count: 10 }, MONDAY, zh)).toBe('工作日（周一至周五） · 共 10 次');
    expect(repeatSummary({ freq: 'monthly', interval: 2, count: 6 }, '2026-12-31', en)).toBe('Every 2 months on day 31 · 6 times');
    expect(repeatSummary(null, MONDAY, en)).toBe('');
  });
});

describe('reminders', () => {
  it('adds and removes offsets in order and reads custom amounts', () => {
    expect(addReminder([60], 10)).toEqual([10, 60]);
    expect(addReminder([10, 60], 10)).toEqual([10, 60]);
    expect(removeReminder([10, 60], 10)).toEqual([60]);
    expect(customReminder(2, 'h')).toBe(120);
    expect(customReminder(9, 'w')).toBeNull();
    expect(customReminder(1.5, 'd')).toBeNull();
  });

  it('labels a chip in the largest whole unit', () => {
    expect(reminderLabel(0, zh)).toBe('准时');
    expect(reminderLabel(15, zh)).toBe('提前 15 分钟');
    expect(reminderLabel(1440, zh)).toBe('提前 1 天');
    expect(reminderLabel(90, en)).toBe('90 minutes before');
    expect(reminderLabel(60, en)).toBe('1 hour before');
    expect(reminderLabel(2880, en)).toBe('2 days before');
  });
});
