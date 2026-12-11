import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import type { AgendaItemInfo, AgendaSettings } from './agenda-types';
import {
  addInput, buildPatch, changeKind, changeStart, customReminder, editorDoneSubject, formErrors, formFromItem, newAgendaForm,
  reminderLabel, repeatFormFrom, repeatFromForm, repeatSummary, saveScopes, seriesPatch, toggleReminder,
  type AgendaForm,
} from './agenda-form-vm';

const en = pickVocab('en');
const zh = pickVocab('zh');
const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-11T20:20:00Z'); // 13:20 in Denver
const settings: AgendaSettings = { defaultTimezone: 'UTC', defaultReminders: { event: [15], deadline: [120, 1440], milestone: [0, 1440] }, imReminders: true };

function form(over: Partial<AgendaForm> = {}): AgendaForm {
  return { ...newAgendaForm({ timeZone: DENVER, now: NOW, settings }), title: 'Sync', ...over };
}

function item(over: Partial<AgendaItemInfo> = {}): AgendaItemInfo {
  return {
    id: 'ag_1', kind: 'event', title: 'Group meeting', allDay: false, start: '2026-12-07T10:00', end: '2026-12-07T11:00',
    timezone: DENVER, reminders: [15], status: 'open', createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0, ...over,
  };
}

describe('new form', () => {
  it('starts at the next full hour today, one hour long, in the device zone', () => {
    const f = newAgendaForm({ timeZone: DENVER, now: NOW, settings, projectId: 'atlas' });
    expect(f).toMatchObject({
      kind: 'event', startDate: '2026-12-11', startTime: '14:00', hasEnd: true, endDate: '2026-12-11', endTime: '15:00',
      timezone: DENVER, projectId: 'atlas', reminders: [15],
    });
    expect(f.repeat).toMatchObject({ preset: 'none', weekdays: [5] });
  });

  it('starts at 09:00 on a picked day and takes the kind defaults', () => {
    const f = newAgendaForm({ timeZone: DENVER, now: NOW, settings }, { date: '2026-12-20', kind: 'deadline' });
    expect(f).toMatchObject({ startDate: '2026-12-20', startTime: '09:00', hasEnd: false, reminders: [120, 1440] });
  });

  it('swaps default reminders with the kind but keeps edited ones', () => {
    expect(changeKind(form(), 'deadline', settings).reminders).toEqual([120, 1440]);
    expect(changeKind(form({ reminders: [30] }), 'deadline', settings).reminders).toEqual([30]);
    expect(changeKind(form(), 'deadline', settings).hasEnd).toBe(false);
  });

  it('moves the end and the weekly day with the start', () => {
    const moved = changeStart(form(), '2026-12-14', '16:30');
    expect(moved).toMatchObject({ endDate: '2026-12-14', endTime: '17:30' });
    expect(moved.repeat.weekdays).toEqual([1]);
  });
});

describe('validation', () => {
  it('flags each broken field', () => {
    expect(formErrors(form())).toEqual([]);
    expect(formErrors(form({ title: '  ' }))).toEqual(['title']);
    expect(formErrors(form({ endTime: '13:00' }))).toEqual(['end']);
    expect(formErrors(form({ timezone: 'Mars/Base' }))).toEqual(['timezone']);
    expect(formErrors(form({ reminders: [1, 2, 3, 4, 5, 6, 7, 8, 9] }))).toEqual(['reminders']);
    expect(formErrors(form({ notes: 'x'.repeat(9000) }))).toEqual(['notes']);
  });

  it('checks the repeat rule only when there is one', () => {
    const repeat = { ...form().repeat, preset: 'weekly' as const, weekdays: [], end: 'until' as const, until: '2026-12-01' };
    expect(formErrors(form({ repeat }))).toEqual(['weekdays', 'until']);
    expect(formErrors(form({ repeat: { ...repeat, preset: 'custom', unit: 'daily', interval: 0, end: 'count', count: 0 } })))
      .toEqual(['interval', 'count']);
    expect(formErrors(form({ repeat: { ...repeat, preset: 'none' } }))).toEqual([]);
  });

  it('ignores the end of an all-day event clock and of a deadline', () => {
    expect(formErrors(form({ allDay: true, endDate: '2026-12-11', endTime: '' }))).toEqual([]);
    expect(formErrors(form({ kind: 'deadline', hasEnd: false, endTime: '01:00' }))).toEqual([]);
  });
});

describe('add input', () => {
  it('joins wall clock, trims text and leaves out empty fields', () => {
    expect(addInput(form({ title: ' Sync ', location: ' ', notes: '' }))).toEqual({
      kind: 'event', title: 'Sync', allDay: false, start: '2026-12-11T14:00', end: '2026-12-11T15:00',
      timezone: DENVER, reminders: [15],
    });
  });

  it('writes all-day dates, deadlines without an end, and the project', () => {
    const input = addInput(form({ kind: 'deadline', hasEnd: false, allDay: true, projectId: 'atlas' }));
    expect(input).toMatchObject({ allDay: true, start: '2026-12-11', projectId: 'atlas' });
    expect(input.end).toBeUndefined();
  });

  it('maps every repeat preset and end', () => {
    const base = form().repeat;
    expect(repeatFromForm({ ...base, preset: 'daily' })).toEqual({ freq: 'daily', interval: 1 });
    expect(repeatFromForm({ ...base, preset: 'weekly', weekdays: [3, 1], end: 'count', count: 5 }))
      .toEqual({ freq: 'weekly', interval: 1, weekdays: [1, 3], count: 5 });
    expect(repeatFromForm({ ...base, preset: 'custom', unit: 'monthly', interval: 2, end: 'until', until: '2027-06-30' }))
      .toEqual({ freq: 'monthly', interval: 2, until: '2027-06-30' });
    expect(repeatFromForm({ ...base, preset: 'none' })).toBeNull();
    expect(repeatFormFrom({ freq: 'weekly', interval: 3, weekdays: [2] }, '2026-12-08'))
      .toMatchObject({ preset: 'custom', unit: 'weekly', interval: 3, weekdays: [2], end: 'never' });
  });
});

describe('update patch', () => {
  it('sends changed fields only, clearing emptied text', () => {
    const initial = formFromItem(item({ location: 'Room 4' }));
    const edited = { ...initial, title: 'Group sync', location: '' };
    expect(buildPatch(initial, edited)).toEqual({ title: 'Group sync', location: '' });
    expect(buildPatch(initial, initial)).toEqual({});
  });

  it('sends a removed repeat as null', () => {
    const initial = formFromItem(item({ repeat: { freq: 'weekly', interval: 1, weekdays: [1] } }));
    const edited = { ...initial, repeat: { ...initial.repeat, preset: 'none' as const } };
    expect(buildPatch(initial, edited)).toEqual({ repeat: null });
  });

  it('offers "this occurrence" only for fields one occurrence can carry', () => {
    const repeating = { repeat: { freq: 'weekly' as const, interval: 1 } };
    expect(saveScopes(repeating, ['title', 'start'])).toEqual(['this', 'following', 'all']);
    expect(saveScopes(repeating, ['title', 'reminders'])).toEqual(['following', 'all']);
    expect(saveScopes({}, ['title'])).toEqual([]);
  });

  it('edits one occurrence from its own times and overrides', () => {
    const series = item({ repeat: { freq: 'weekly', interval: 1 }, notes: 'agenda', overrides: { '2026-12-14': { notes: 'moved' } } });
    const f = formFromItem(series, {
      itemId: 'ag_1', occurrence: '2026-12-14', kind: 'event', title: 'Group meeting', allDay: false, timezone: DENVER,
      start: '2026-12-14T11:00', end: '2026-12-14T12:00', startAt: 0, status: 'open', repeating: true, overdue: false,
    });
    expect(f).toMatchObject({ startDate: '2026-12-14', startTime: '11:00', endTime: '12:00', notes: 'moved' });
  });

  it('carries an occurrence move onto the series start', () => {
    const series = item();
    const patch = seriesPatch({ start: '2026-12-15T09:30', end: '2026-12-15T10:30' }, series, { start: '2026-12-14T10:00' });
    expect(patch).toEqual({ start: '2026-12-08T09:30', end: '2026-12-08T10:30' });
    expect(seriesPatch({ title: 'x' }, series, { start: '2026-12-14T10:00' })).toEqual({ title: 'x' });
  });
});

describe('reminders', () => {
  it('toggles presets in order and reads custom amounts', () => {
    expect(toggleReminder([60], 10)).toEqual([10, 60]);
    expect(toggleReminder([10, 60], 10)).toEqual([60]);
    expect(customReminder(2, 'h')).toBe(120);
    expect(customReminder(9, 'w')).toBeNull();
    expect(customReminder(1.5, 'd')).toBeNull();
  });

  it('labels in the largest whole unit', () => {
    expect(reminderLabel(0, en)).toBe('At time');
    expect(reminderLabel(90, en)).toBe('90m before');
    expect(reminderLabel(1440, en)).toBe('1d before');
    expect(reminderLabel(10080, zh)).toBe('提前1周');
  });
});

describe('repeat summary', () => {
  it('describes the rule and its end', () => {
    expect(repeatSummary({ freq: 'weekly', interval: 1, weekdays: [1, 3], until: '2026-12-31' }, '2026-12-07', en))
      .toBe('Every week on Mon, Wed · until Dec 31');
    expect(repeatSummary({ freq: 'weekly', interval: 1, weekdays: [1, 3] }, '2026-12-07', zh)).toBe('每周一、周三');
    expect(repeatSummary({ freq: 'monthly', interval: 2, count: 6 }, '2026-12-31', en)).toBe('Every 2 months on day 31 · 6 times');
    expect(repeatSummary({ freq: 'yearly', interval: 1 }, '2026-03-14', zh)).toBe('每年 3月14日');
    expect(repeatSummary(null, '2026-03-14', en)).toBe('');
  });
});

describe('editor done button', () => {
  const occurrence = {
    itemId: 'ag_d', occurrence: '2026-12-15', kind: 'deadline' as const, title: 'Report', allDay: false, timezone: 'UTC',
    start: '2026-12-15T17:00', startAt: Date.parse('2026-12-15T17:00:00Z'), status: 'done' as const, repeating: true, overdue: false,
  };

  it('flips a saved deadline, the opened occurrence of a repeating one', () => {
    const single = item({ id: 'ag_d', kind: 'deadline', start: '2026-12-15T17:00', status: 'open' });
    expect(editorDoneSubject(single)).toEqual({ itemId: 'ag_d', occurrence: '2026-12-15', repeating: false, status: 'open' });
    const series = item({ id: 'ag_d', kind: 'deadline', repeat: { freq: 'weekly', interval: 1 } });
    expect(editorDoneSubject(series, occurrence)).toEqual({ itemId: 'ag_d', occurrence: '2026-12-15', repeating: true, status: 'done' });
  });

  it('offers nothing for events or a repeating deadline opened without its occurrence', () => {
    expect(editorDoneSubject(item({ kind: 'event' }))).toBeNull();
    expect(editorDoneSubject(item({ kind: 'deadline', repeat: { freq: 'daily', interval: 1 } }))).toBeNull();
  });
});

describe('milestone kind', () => {
  it('drops the end when an event becomes a milestone, and takes the milestone reminders', () => {
    const changed = changeKind(form({ hasEnd: true }), 'milestone', settings);
    expect(changed).toMatchObject({ kind: 'milestone', hasEnd: false, reminders: [0, 1440] });
    const event = item({ end: '2026-12-07T11:00' });
    const patch = buildPatch(formFromItem(event), changeKind(formFromItem(event), 'milestone', settings));
    expect(patch).toMatchObject({ kind: 'milestone', end: '' });
    expect(addInput(changed).end).toBeUndefined();
  });

  it('falls back to an at-time reminder when the settings predate milestones, and has no done button', () => {
    const older = { ...settings, defaultReminders: { event: [15], deadline: [120] } } as unknown as AgendaSettings;
    expect(changeKind(form(), 'milestone', older).reminders).toEqual([0]);
    expect(editorDoneSubject(item({ kind: 'milestone' }))).toBeNull();
  });
});

describe('memo kind', () => {
  const clock = { now: NOW, timeZone: DENVER };
  const memo = item({ kind: 'memo', title: 'Buy tape', start: undefined, end: undefined, timezone: undefined, allDay: undefined, reminders: [] });

  it('starts a memo with no time and checks only its title and notes', () => {
    const f = newAgendaForm({ timeZone: DENVER, now: NOW, settings, projectId: 'atlas' }, { kind: 'memo' });
    expect(f).toMatchObject({ kind: 'memo', startDate: '', startTime: '', hasEnd: false, reminders: [], projectId: 'atlas' });
    expect(formErrors(f)).toEqual(['title']);
    expect(formErrors({ ...f, title: 'Buy tape' })).toEqual([]);
    expect(addInput({ ...f, title: ' Buy tape ', notes: '2 rolls' })).toEqual({ kind: 'memo', title: 'Buy tape', projectId: 'atlas', notes: '2 rolls' });
  });

  it('opens a saved memo with blank times', () => {
    expect(formFromItem(memo)).toMatchObject({ kind: 'memo', title: 'Buy tape', startDate: '', startTime: '', timezone: '', reminders: [] });
  });

  it('gives a memo turning timed a sensible time', () => {
    const f = formFromItem(memo);
    expect(changeKind(f, 'deadline', settings, clock)).toMatchObject({
      startDate: '2026-12-11', startTime: '23:59', allDay: false, hasEnd: false, timezone: DENVER, reminders: [120, 1440],
    });
    expect(changeKind(f, 'event', settings, clock)).toMatchObject({
      startDate: '2026-12-11', startTime: '14:00', hasEnd: true, endDate: '2026-12-11', endTime: '15:00', reminders: [15],
    });
    expect(changeKind(f, 'milestone', settings, clock)).toMatchObject({ allDay: true, startDate: '2026-12-11', reminders: [0, 1440] });
  });

  it('rolls those times over to tomorrow late in the day', () => {
    const late = { now: Date.parse('2026-12-12T06:59:30Z'), timeZone: DENVER }; // 23:59:30 in Denver
    expect(changeKind(formFromItem(memo), 'deadline', settings, late)).toMatchObject({ startDate: '2026-12-12', startTime: '23:59' });
    expect(changeKind(formFromItem(memo), 'event', settings, late)).toMatchObject({
      startDate: '2026-12-12', startTime: '00:00', endDate: '2026-12-12', endTime: '01:00',
    });
  });

  it('keeps the times of an item switched to memo and back', () => {
    const timed = form({ kind: 'deadline', startDate: '2026-12-20', startTime: '08:30' });
    expect(changeKind(changeKind(timed, 'memo', settings, clock), 'deadline', settings, clock)).toMatchObject({ startDate: '2026-12-20', startTime: '08:30' });
  });

  it('patches every time field onto a memo turning timed, and only the kind onto an item turning memo', () => {
    const toDeadline = buildPatch(formFromItem(memo), changeKind(formFromItem(memo), 'deadline', settings, clock));
    expect(toDeadline).toEqual({ kind: 'deadline', title: 'Buy tape', allDay: false, start: '2026-12-11T23:59', timezone: DENVER, reminders: [120, 1440] });
    const event = formFromItem(item());
    expect(buildPatch(event, changeKind(event, 'memo', settings, clock))).toEqual({ kind: 'memo' });
    expect(buildPatch(event, { ...changeKind(event, 'memo', settings, clock), title: 'Call back', location: 'Lab' })).toEqual({ kind: 'memo', title: 'Call back' });
  });

  it('patches only its own fields onto a memo that stays a memo, whatever time the form holds', () => {
    const initial = formFromItem(memo);
    const edited = { ...initial, title: 'Buy tape x2', notes: 'Wide rolls', startDate: '2026-12-20', startTime: '10:00', timezone: DENVER, location: 'Lab', reminders: [15] };
    expect(buildPatch(initial, edited)).toEqual({ title: 'Buy tape x2', notes: 'Wide rolls' });
    expect(buildPatch(initial, { ...initial, startDate: '2026-12-20', timezone: DENVER })).toEqual({});
  });

  it('turns a repeating item into a memo only as a whole series', () => {
    const series = item({ repeat: { freq: 'weekly', interval: 1 } });
    expect(saveScopes(series, ['kind'], 'memo')).toEqual(['all']);
    expect(saveScopes(series, ['kind'], 'deadline')).toEqual(['following', 'all']);
  });

  it('marks a memo done from the editor', () => {
    expect(editorDoneSubject(memo)).toEqual({ itemId: 'ag_1', occurrence: '', repeating: false, status: 'open' });
  });
});
