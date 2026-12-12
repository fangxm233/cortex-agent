import { describe, expect, it } from 'vitest';
import type { AgendaItemInfo, AgendaSettings } from './agenda-types';
import {
  addInput, buildPatch, changeKind, changeStart, changedFields, editorDoneSubject, formErrors, formFromItem, newAgendaForm, saveScopes,
  seriesPatch, setHasEnd, setUndated, type AgendaForm,
} from './agenda-form-vm';

const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-11T20:20:00Z'); // 13:20 in Denver
const clock = { now: NOW, timeZone: DENVER };
const settings: AgendaSettings = { defaultTimezone: 'UTC', defaultReminders: { event: [15], task: [120, 1440] }, imReminders: true };

function form(over: Partial<AgendaForm> = {}): AgendaForm {
  return { ...newAgendaForm({ timeZone: DENVER, now: NOW, settings }), title: 'Sync', ...over };
}

function item(over: Partial<AgendaItemInfo> = {}): AgendaItemInfo {
  return {
    id: 'ag_1', kind: 'event', title: 'Group meeting', allDay: false, start: '2026-12-07T10:00', end: '2026-12-07T11:00',
    timezone: DENVER, reminders: [15], status: 'open', createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0, ...over,
  };
}

const undatedTask = item({ kind: 'task', title: 'Buy tape', start: undefined, end: undefined, timezone: undefined, reminders: [], notes: '2 rolls' });

describe('new form', () => {
  it('starts an event at the next full hour today, one hour long, in the device zone', () => {
    const f = newAgendaForm({ timeZone: DENVER, now: NOW, settings, projectId: 'atlas' });
    expect(f).toMatchObject({
      kind: 'event', undated: false, startDate: '2026-12-11', startTime: '14:00', hasEnd: true, endDate: '2026-12-11', endTime: '15:00',
      timezone: DENVER, projectId: 'atlas', reminders: [15],
    });
    expect(f.repeat).toMatchObject({ preset: 'none', weekdays: [5] });
  });

  it('starts at 09:00 on a picked day; a task is due at 23:59 with the task reminders', () => {
    expect(newAgendaForm({ timeZone: DENVER, now: NOW, settings }, { date: '2026-12-20' })).toMatchObject({ startDate: '2026-12-20', startTime: '09:00' });
    expect(newAgendaForm({ timeZone: DENVER, now: NOW, settings }, { date: '2026-12-20', kind: 'task' }))
      .toMatchObject({ startDate: '2026-12-20', startTime: '23:59', hasEnd: false, reminders: [120, 1440] });
  });

  it('starts an undated task with no reminders, and a late-night task tomorrow', () => {
    expect(newAgendaForm({ timeZone: DENVER, now: NOW, settings }, { kind: 'task', undated: true })).toMatchObject({ undated: true, reminders: [] });
    const late = Date.parse('2026-12-12T06:59:30Z'); // 23:59:30 in Denver
    expect(newAgendaForm({ timeZone: DENVER, now: late, settings }, { kind: 'task' })).toMatchObject({ startDate: '2026-12-12', startTime: '23:59' });
  });

  it('moves the end and the weekly day with the start', () => {
    const moved = changeStart(form(), '2026-12-14', '16:30');
    expect(moved).toMatchObject({ endDate: '2026-12-14', endTime: '17:30' });
    expect(moved.repeat.weekdays).toEqual([1]);
  });

  it('adds an end an hour after the start, or removes it', () => {
    const point = form({ hasEnd: false, startTime: '10:00' });
    expect(setHasEnd(point, true)).toMatchObject({ hasEnd: true, endDate: '2026-12-11', endTime: '11:00' });
    expect(setHasEnd(form(), false).hasEnd).toBe(false);
  });
});

describe('kind conversion', () => {
  it('turns an event into a task due at its start, with the task reminders', () => {
    const task = changeKind(form(), 'task', settings, clock);
    expect(task).toMatchObject({ kind: 'task', undated: false, startDate: '2026-12-11', startTime: '14:00', hasEnd: false, reminders: [120, 1440] });
    expect(changeKind(form({ reminders: [30] }), 'task', settings, clock).reminders).toEqual([30]);
  });

  it('turns a dated task into a point-in-time event, and an undated one into the next full hour', () => {
    const due = form({ kind: 'task', hasEnd: false, startTime: '23:59', reminders: [120, 1440] });
    expect(changeKind(due, 'event', settings, clock)).toMatchObject({ kind: 'event', startTime: '23:59', hasEnd: false, reminders: [15] });
    expect(changeKind(formFromItem(undatedTask, undefined, clock), 'event', settings, clock)).toMatchObject({
      kind: 'event', undated: false, startDate: '2026-12-11', startTime: '14:00', hasEnd: true, endTime: '15:00', reminders: [15],
    });
  });

  it('switches a task between dated and undated, keeping the due behind the switch', () => {
    const due = changeKind(form(), 'task', settings, clock);
    const off = setUndated(due, true, settings);
    expect(off).toMatchObject({ undated: true, reminders: [], startDate: '2026-12-11', startTime: '14:00' });
    expect(off.repeat.preset).toBe('none');
    expect(setUndated(off, false, settings)).toMatchObject({ undated: false, reminders: [120, 1440], startTime: '14:00' });
    expect(setUndated(form(), true, settings)).toEqual(form());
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
    expect(formErrors(form({ repeat: { ...repeat, preset: 'none' } }))).toEqual([]);
  });

  it('checks only the text of an undated task, and no end on a task', () => {
    expect(formErrors(form({ kind: 'task', undated: true, timezone: 'Mars/Base', startDate: '' }))).toEqual([]);
    expect(formErrors(form({ kind: 'task', undated: true, title: '' }))).toEqual(['title']);
    expect(formErrors(form({ kind: 'task', hasEnd: false, endTime: '01:00' }))).toEqual([]);
  });
});

describe('add input', () => {
  it('joins wall clock, trims text and leaves out empty fields', () => {
    expect(addInput(form({ title: ' Sync ', location: ' ', notes: '' }))).toEqual({
      kind: 'event', title: 'Sync', allDay: false, start: '2026-12-11T14:00', end: '2026-12-11T15:00', timezone: DENVER, reminders: [15],
    });
  });

  it('sends a point-in-time event and a task without an end', () => {
    expect(addInput(form({ hasEnd: false })).end).toBeUndefined();
    const input = addInput(form({ kind: 'task', hasEnd: false, allDay: true, projectId: 'atlas' }));
    expect(input).toMatchObject({ kind: 'task', allDay: true, start: '2026-12-11', projectId: 'atlas' });
    expect(input.end).toBeUndefined();
  });

  it('sends only the text of an undated task', () => {
    const f = { ...newAgendaForm({ timeZone: DENVER, now: NOW, settings, projectId: 'atlas' }, { kind: 'task', undated: true }), title: ' Buy tape ', location: 'Lab', notes: '2 rolls' };
    expect(addInput(f)).toEqual({ kind: 'task', title: 'Buy tape', projectId: 'atlas', location: 'Lab', notes: '2 rolls' });
  });
});

describe('update patch', () => {
  it('sends changed fields only, clearing emptied text', () => {
    const initial = formFromItem(item({ location: 'Room 4' }));
    expect(buildPatch(initial, { ...initial, title: 'Group sync', location: '' })).toEqual({ title: 'Group sync', location: '' });
    expect(buildPatch(initial, initial)).toEqual({});
  });

  it('sends a removed repeat as null', () => {
    const initial = formFromItem(item({ repeat: { freq: 'weekly', interval: 1, weekdays: [1] } }));
    expect(buildPatch(initial, { ...initial, repeat: { ...initial.repeat, preset: 'none' } })).toEqual({ repeat: null });
  });

  it('turns an event into a task without touching its end (the server drops it)', () => {
    const initial = formFromItem(item());
    expect(buildPatch(initial, changeKind(initial, 'task', settings, clock))).toEqual({ kind: 'task', reminders: [120, 1440] });
  });

  it('clears a task due with start: null, and sends every time field when it gains one', () => {
    const dated = formFromItem(item({ kind: 'task', start: '2026-12-20T23:59', end: undefined, reminders: [120] }), undefined, clock);
    expect(buildPatch(dated, setUndated(dated, true, settings))).toEqual({ start: null });
    const undated = formFromItem(undatedTask, undefined, clock);
    expect(buildPatch(undated, setUndated(undated, false, settings))).toEqual({
      kind: 'task', title: 'Buy tape', notes: '2 rolls', allDay: false, start: '2026-12-11T23:59', timezone: DENVER, reminders: [120, 1440],
    });
  });

  it('counts taking a date away, or giving one, as a change even when the time fields stay put', () => {
    const dated = formFromItem(item({ kind: 'task', start: '2026-12-20T23:59', end: undefined, reminders: [120] }), undefined, clock);
    expect(changedFields(dated, { ...dated, undated: true })).toEqual(['start']);
    const undated = formFromItem(undatedTask, undefined, clock);
    expect(changedFields(undated, { ...undated, undated: false })).toContain('start');
    expect(changedFields(undated, undated)).toEqual([]);
  });

  it('patches only the text of an undated task, whatever time the form holds', () => {
    const initial = formFromItem(undatedTask, undefined, clock);
    const edited = { ...initial, title: 'Buy tape x2', location: 'Lab', startDate: '2026-12-20', timezone: 'UTC', reminders: [15] };
    expect(buildPatch(initial, edited)).toEqual({ title: 'Buy tape x2', location: 'Lab' });
  });

  it('offers "this occurrence" only for fields one occurrence can carry, and only "all" to undate a series', () => {
    const repeating = { repeat: { freq: 'weekly' as const, interval: 1 } };
    expect(saveScopes(repeating, ['title', 'start'])).toEqual(['this', 'following', 'all']);
    expect(saveScopes(repeating, ['title', 'reminders'])).toEqual(['following', 'all']);
    expect(saveScopes(repeating, ['title'], { undated: true })).toEqual(['all']);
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
    expect(seriesPatch({ start: '2026-12-15T09:30', end: '2026-12-15T10:30' }, series, { start: '2026-12-14T10:00' }))
      .toEqual({ start: '2026-12-08T09:30', end: '2026-12-08T10:30' });
    expect(seriesPatch({ title: 'x' }, series, { start: '2026-12-14T10:00' })).toEqual({ title: 'x' });
  });
});

describe('editor done button', () => {
  const occurrence = {
    itemId: 'ag_d', occurrence: '2026-12-15', kind: 'task' as const, title: 'Report', allDay: false, timezone: 'UTC',
    start: '2026-12-15T17:00', startAt: Date.parse('2026-12-15T17:00:00Z'), status: 'done' as const, repeating: true, overdue: false,
  };

  it('flips a task: a dated one, the opened occurrence of a repeating one, an undated one', () => {
    expect(editorDoneSubject(item({ id: 'ag_d', kind: 'task', start: '2026-12-15T17:00' })))
      .toEqual({ itemId: 'ag_d', occurrence: '2026-12-15', repeating: false, status: 'open' });
    const series = item({ id: 'ag_d', kind: 'task', repeat: { freq: 'weekly', interval: 1 } });
    expect(editorDoneSubject(series, occurrence)).toEqual({ itemId: 'ag_d', occurrence: '2026-12-15', repeating: true, status: 'done' });
    expect(editorDoneSubject(undatedTask)).toEqual({ itemId: 'ag_1', occurrence: '', repeating: false, status: 'open' });
  });

  it('offers nothing for events or a repeating task opened without its occurrence', () => {
    expect(editorDoneSubject(item())).toBeNull();
    expect(editorDoneSubject(item({ kind: 'task', repeat: { freq: 'daily', interval: 1 } }))).toBeNull();
  });
});
