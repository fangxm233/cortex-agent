import { describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgendaFile, AgendaItem } from '../../../src/core/types/agenda.js';
import { setLocale } from '../../../src/core/i18n.js';
import type { CortexEventInput } from '../../../src/events/index.js';
import { createAgendaService, type AgendaServiceDeps } from '../../../src/domain/agenda/agenda-service.js';
import { createAgendaIcs } from '../../../src/domain/agenda/agenda-ics.js';
import { AgendaError } from '../../../src/domain/agenda/agenda-validate.js';
import { listAgenda, toItemInfo } from '../../../src/domain/agenda/agenda-view.js';
import { serializeIcs } from '../../../src/domain/agenda/ics-export.js';
import { createReminderEngine } from '../../../src/domain/agenda/reminder-engine.js';
import { planReminders } from '../../../src/domain/agenda/reminder-plan.js';
import { AgendaRepo } from '../../../src/store/agenda-repo.js';
import { dated } from './_dated.js';

setLocale('en');
const DENVER = 'America/Denver';
const AOE = 'Etc/GMT+12';
const NOW = Date.parse('2026-12-11T17:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const by = { createdBy: { type: 'user' as const } };

function harness() {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: DENVER, defaultReminders: { event: [15], task: [1440, 120] }, imReminders: true },
  };
  let ids = 0;
  const clock = { now: NOW };
  const events: CortexEventInput[] = [];
  const deps: AgendaServiceDeps = {
    repo: { read: async () => data, mutate: async (fn) => { const { next, result } = fn(structuredClone(data)); data = next; return result; } },
    publish: (e) => events.push(e), now: () => clock.now,
    newId: () => `ag_tk${String(++ids).padStart(6, '0')}`, projectExists: (id) => id === 'nimbus' || id === 'orchard',
  };
  return { service: createAgendaService(deps), ics: createAgendaIcs(deps), data: () => data, clock, events };
}

async function errorOf(p: Promise<unknown>): Promise<string | null> {
  const err = await p.then(() => null, (e) => e);
  return err instanceof AgendaError ? `${err.code}: ${err.message}` : null;
}

const UNDATED = 'invalid-args: A task without a due date has no time zone, reminders, repeat or wake: set a start first';

describe('validation', () => {
  test('an undated task stores only its text, project and state', async () => {
    const h = harness();
    const m = await h.service.add({ kind: 'task', title: ' Order reagents ', projectId: 'nimbus', location: 'Store room', notes: 'two boxes' }, by);
    expect(m).toEqual({
      id: 'ag_tk000001', kind: 'task', title: 'Order reagents', location: 'Store room', projectId: 'nimbus', notes: 'two boxes',
      status: 'open', createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW,
    });
    expect(h.events).toEqual([{ type: 'agenda.changed', projectId: 'nimbus' }]);
    expect(toItemInfo(m)).toEqual({
      id: 'ag_tk000001', kind: 'task', title: 'Order reagents', location: 'Store room', projectId: 'nimbus', notes: 'two boxes',
      status: 'open', createdBy: { type: 'user' }, createdAt: NOW, updatedAt: NOW, allDay: false, reminders: [],
    });
  });

  test('time fields on an undated task are rejected; empty ones are not', async () => {
    const h = harness();
    const task = { kind: 'task' as const, title: 'Note' };
    for (const extra of [{ timezone: 'UTC' }, { reminders: [15] }, { allDay: true }, { end: '2026-12-15' }, { repeat: { freq: 'daily' as const, interval: 1 } }]) {
      expect(await errorOf(h.service.add({ ...task, ...extra }, by))).toBe(UNDATED);
    }
    expect(await errorOf(h.service.add(task, { ...by, wake: { sessionId: 's-1' } }))).toBe(UNDATED);
    const ok = await h.service.add({ ...task, start: null, allDay: false, reminders: [], end: null, repeat: null }, by);
    expect(ok).not.toHaveProperty('start');
    expect(await errorOf(h.service.update(ok.id, { patch: { reminders: [60] } }))).toBe(UNDATED);
    expect(await errorOf(h.service.update(ok.id, { patch: { wake: { sessionId: 's-1' } } }))).toBe(UNDATED);
  });

  test('an event needs a start and may have no end; a task has no end; only a task is done', async () => {
    const h = harness();
    expect(await errorOf(h.service.add({ kind: 'event', title: 'Sync' }, by))).toBe('invalid-args: An event needs a start');
    const point = dated(await h.service.add({ kind: 'event', title: 'Results out', start: '2026-12-01' }, by));
    expect(point).toMatchObject({ kind: 'event', allDay: true, start: '2026-12-01', reminders: [15] });
    expect(point).not.toHaveProperty('end');
    expect(await errorOf(h.service.add({ kind: 'task', title: 'Form', start: '2026-12-20', end: '2026-12-21' }, by)))
      .toBe('invalid-args: A task has a due time only, no end');
    expect(await errorOf(h.service.update(point.id, { patch: { status: 'done' } }))).toBe('invalid-args: Only tasks can be marked done');
    // An event long past is never overdue.
    const list = await h.service.list({ from: NOW - 30 * DAY, to: NOW });
    expect(list.occurrences.map((o) => [o.title, o.overdue])).toEqual([['Results out', false]]);
    expect(list.overdue).toEqual([]);
  });

  test('done sets completedAt, reopening clears it, dated or not', async () => {
    const h = harness();
    const undated = await h.service.add({ kind: 'task', title: 'Note' }, by);
    const due = await h.service.add({ kind: 'task', title: 'Form', start: '2026-12-20' }, by);
    h.clock.now = NOW + 5 * MIN;
    for (const id of [undated.id, due.id]) {
      expect(await h.service.update(id, { patch: { status: 'done' } })).toMatchObject({ status: 'done', completedAt: NOW + 5 * MIN });
    }
    h.clock.now = NOW + 9 * MIN;
    expect(await h.service.update(undated.id, { patch: { status: 'done' } })).toMatchObject({ completedAt: NOW + 5 * MIN });
    const open = await h.service.update(undated.id, { patch: { status: 'open' } });
    expect(open.status).toBe('open');
    expect(open).not.toHaveProperty('completedAt');
  });
});

describe('kind and date conversion', () => {
  test('an event becomes a task due at its start: end gone, wake kept', async () => {
    const h = harness();
    const ev = await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-14T10:00', end: '2026-12-14T11:00', location: 'Lab' }, { ...by, wake: { sessionId: 's-1' } });
    const task = dated(await h.service.update(ev.id, { patch: { kind: 'task' } }));
    expect(task).toMatchObject({ kind: 'task', start: '2026-12-14T10:00', location: 'Lab', status: 'open', wake: { sessionId: 's-1' } });
    expect(task).not.toHaveProperty('end');
    expect(task).not.toHaveProperty('endAt');
  });

  test('a task becomes an event only with a start, and drops its done state', async () => {
    const h = harness();
    const undated = await h.service.add({ kind: 'task', title: 'Note' }, by);
    expect(await errorOf(h.service.update(undated.id, { patch: { kind: 'event' } }))).toBe('invalid-args: An event needs a start');
    const due = await h.service.add({ kind: 'task', title: 'Form', start: '2026-12-20T17:00' }, by);
    await h.service.update(due.id, { patch: { status: 'done' } });
    const ev = await h.service.update(due.id, { patch: { kind: 'event' } });
    expect(ev).toMatchObject({ kind: 'event', status: 'open', start: '2026-12-20T17:00' });
    expect(ev).not.toHaveProperty('completedAt');
  });

  test('start null makes a task undated: every time field and the wake go, the done state stays', async () => {
    const h = harness();
    const due = await h.service.add({ kind: 'task', title: 'Form', start: '2026-12-20T17:00', location: 'Office', notes: 'n' }, { ...by, wake: { sessionId: 's-1' } });
    h.clock.now = NOW + MIN;
    await h.service.update(due.id, { patch: { status: 'done' } });
    const undated = await h.service.update(due.id, { patch: { start: null, timezone: DENVER, reminders: [60] } });
    expect(undated).toEqual({
      id: due.id, kind: 'task', title: 'Form', location: 'Office', notes: 'n', status: 'done', completedAt: NOW + MIN,
      createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW + MIN,
    });
  });

  test('a series loses its due date only with scope all, and its done occurrences with it', async () => {
    const h = harness();
    const s = await h.service.add({ kind: 'task', title: 'Weekly report', start: '2026-12-14T17:00', repeat: { freq: 'weekly', interval: 1 } }, by);
    await h.service.update(s.id, { occurrence: '2026-12-14', patch: { status: 'done' } });
    const scopeErr = 'invalid-args: A repeating task loses its due date only as a whole series: use scope "all"';
    expect(await errorOf(h.service.update(s.id, { occurrence: '2026-12-21', patch: { start: null } }))).toBe(scopeErr);
    expect(await errorOf(h.service.update(s.id, { occurrence: '2026-12-21', scope: 'following', patch: { start: '' } }))).toBe(scopeErr);
    const undated = await h.service.update(s.id, { occurrence: '2026-12-21', scope: 'all', patch: { start: null } });
    expect(Object.keys(undated).sort()).toEqual(['createdAt', 'createdBy', 'id', 'kind', 'reminderState', 'status', 'title', 'updatedAt']);
    expect(undated.status).toBe('open');
    expect(h.data().items).toHaveLength(1);
  });

  test('an undated task given a start takes the default zone and task reminders, and stays done', async () => {
    const h = harness();
    const m = await h.service.add({ kind: 'task', title: 'Submit', notes: 'portal' }, by);
    await h.service.update(m.id, { patch: { status: 'done' } });
    const d = dated(await h.service.update(m.id, { patch: { start: '2026-12-20T17:00' } }));
    expect(d).toMatchObject({
      kind: 'task', title: 'Submit', notes: 'portal', allDay: false, start: '2026-12-20T17:00', timezone: DENVER,
      reminders: [1440, 120], startAt: Date.parse('2026-12-21T00:00:00Z'), status: 'done', completedAt: NOW,
    });
    const ev = dated(await h.service.update(m.id, { patch: { start: null } }).then(() => h.service.update(m.id, { patch: { kind: 'event', start: '2026-12-14', timezone: 'UTC', reminders: [60] } })));
    expect(ev).toMatchObject({ kind: 'event', allDay: true, timezone: 'UTC', reminders: [60], status: 'open' });
  });

  test('a series changing kind keeps only the occurrence changes the new kind can hold', async () => {
    const h = harness();
    const s = await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-14T10:00', end: '2026-12-14T11:00', repeat: { freq: 'weekly', interval: 1 } }, by);
    await h.service.update(s.id, { occurrence: '2026-12-21', patch: { end: '2026-12-21T12:00', title: 'Long sync' } });
    const task = dated(await h.service.update(s.id, { scope: 'all', patch: { kind: 'task' } }));
    expect(task.overrides).toEqual({ '2026-12-21': { title: 'Long sync' } });
    await h.service.update(s.id, { occurrence: '2026-12-28', patch: { status: 'done' } });
    const back = dated(await h.service.update(s.id, { scope: 'all', patch: { kind: 'event' } }));
    expect(back.overrides).toEqual({ '2026-12-21': { title: 'Long sync' } });
  });
});

describe('agenda.tasks and the calendar views', () => {
  async function seed() {
    const h = harness();
    const add = async (input: Parameters<typeof h.service.add>[0]) => {
      h.clock.now += MIN;
      return h.service.add(input, by);
    };
    const reagents = await add({ kind: 'task', title: 'Order reagents', projectId: 'nimbus' });
    const draft = await add({ kind: 'task', title: 'Read the draft', notes: 'section 3 figures' });
    const room = await add({ kind: 'task', title: 'Book the room', projectId: 'orchard' });
    const later = await add({ kind: 'task', title: 'Camera ready', start: '2027-01-20', projectId: 'nimbus' });
    const soon = await add({ kind: 'task', title: 'Rebuttal', start: '2026-12-15T23:59', timezone: AOE });
    const overdue = await add({ kind: 'task', title: 'Report', start: '2026-12-01T17:00', projectId: 'nimbus' });
    // Weekly since 2026-12-07: the 12-07 one is done, so its next due is 12-14.
    const weekly = await add({ kind: 'task', title: 'Weekly log', start: '2026-12-07T09:00', repeat: { freq: 'weekly', interval: 1 } });
    await h.service.update(weekly.id, { occurrence: '2026-12-07', patch: { status: 'done' } });
    const ended = await add({ kind: 'task', title: 'Two checks', start: '2026-12-08T09:00', repeat: { freq: 'daily', interval: 1, count: 2 } });
    for (const date of ['2026-12-08', '2026-12-09']) await h.service.update(ended.id, { occurrence: date, patch: { status: 'done' } });
    await add({ kind: 'event', title: 'Sync', start: '2026-12-14T10:00' });
    h.clock.now += MIN;
    await h.service.update(reagents.id, { patch: { status: 'done' } });
    h.clock.now += MIN;
    await h.service.update(room.id, { patch: { status: 'done' } });
    return { h, reagents, draft, room, later, soon, overdue, weekly, ended };
  }

  test('open dated by due, then undated newest first, then done most recent first', async () => {
    const { h, reagents, draft, room, later, soon, overdue, weekly, ended } = await seed();
    const ids = async (q: Parameters<typeof h.service.tasks>[0]) => (await h.service.tasks(q)).map((m) => m.id);
    expect(await ids({})).toEqual([overdue.id, weekly.id, soon.id, later.id, draft.id]);
    expect(await ids({ includeDone: true })).toEqual([overdue.id, weekly.id, soon.id, later.id, draft.id, room.id, reagents.id, ended.id]);
    expect(await ids({ includeDone: true, projectId: 'nimbus' })).toEqual([overdue.id, later.id, reagents.id]);
    expect(await ids({ query: 'FIGURES' })).toEqual([draft.id]);
    const all = await h.service.tasks({ includeDone: true });
    expect(all.find((t) => t.id === weekly.id)?.nextDue).toEqual({ occurrence: '2026-12-14', startAt: Date.parse('2026-12-14T16:00:00Z') });
    expect(all.filter((t) => t.nextDue).map((t) => t.id)).toEqual([weekly.id]);
  });

  test('undated tasks never reach occurrences, overdue or items of agenda.list', async () => {
    const { h, overdue } = await seed();
    const all = await h.service.list({ from: NOW - 30 * DAY, to: NOW + 60 * DAY, includeDone: true });
    expect(all.items.every((i) => i.start !== undefined)).toBe(true);
    expect(all.occurrences.some((o) => o.title === 'Order reagents')).toBe(false);
    expect(all.overdue.map((o) => o.itemId)).toEqual([overdue.id]);
    const tasks = await h.service.list({ from: NOW - 30 * DAY, to: NOW + 60 * DAY, kind: 'task' });
    expect(new Set(tasks.occurrences.map((o) => o.kind))).toEqual(new Set(['task']));
  });
});

describe('the reminder engine ignores undated tasks', () => {
  test('planning skips them and writes nothing for them', async () => {
    const h = harness();
    const undated = await h.service.add({ kind: 'task', title: 'Note' }, by);
    const ev = await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-11T10:15' }, by);
    const plan = planReminders(h.data().items, NOW);
    expect(plan.fired.map((f) => f.item.id)).toEqual([ev.id]);
    expect([...plan.states.keys()]).toEqual([ev.id]);
    expect(planReminders([undated], NOW)).toEqual({ states: new Map(), fired: [], nextDueAt: null });
  });

  test('a pass over undated tasks only neither fires nor writes', async () => {
    const h = harness();
    await h.service.add({ kind: 'task', title: 'Note' }, by);
    let writes = 0;
    const delivered: string[] = [];
    const engine = createReminderEngine({
      repo: { read: async () => h.data(), mutate: async () => { writes += 1; throw new Error('no write expected'); } },
      now: () => NOW, publish: () => {}, subscribe: () => () => {},
      deliver: async (fired) => { delivered.push(fired.id); },
    });
    await engine.runPass();
    engine.stop();
    expect({ writes, delivered }).toEqual({ writes: 0, delivered: [] });
  });
});

describe('task ICS', () => {
  const undated = (over: Partial<AgendaItem> = {}): AgendaItem => ({
    id: 'ag_tk000009', kind: 'task', title: 'Order reagents', notes: 'two boxes', projectId: 'nimbus', status: 'open',
    createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW, ...over,
  } as AgendaItem);

  test('an undated task is a VTODO with no DTSTART or DUE; a dated one a VEVENT marked task', async () => {
    const h = harness();
    await h.service.add({ kind: 'task', title: 'Rebuttal', start: '2026-12-15T23:59', timezone: AOE }, by);
    const text = serializeIcs([
      undated(), undated({ id: 'ag_tk000010', title: 'Done one', status: 'done', completedAt: Date.parse('2026-12-10T08:30:00Z') }), ...h.data().items,
    ], NOW);
    const todos = text.split('BEGIN:VTODO').slice(1).map((t) => t.split('END:VTODO')[0]);
    expect(todos[0]).toBe([
      '', 'UID:ag_tk000009@cortex', 'DTSTAMP:20261211T170000Z', 'SUMMARY:Order reagents', 'DESCRIPTION:two boxes',
      'CATEGORIES:nimbus', 'X-CORTEX-PROJECT:nimbus', 'X-CORTEX-KIND:task', '',
    ].join('\r\n'));
    expect(todos[1]).toContain('STATUS:COMPLETED\r\nCOMPLETED:20261210T083000Z');
    expect(todos.join('')).not.toMatch(/DTSTART|DUE/);
    expect(text).toContain('DTSTART:20261216T115900Z\r\nDTEND:20261216T115900Z');
    expect(text).toMatch(/BEGIN:VEVENT[^]*X-CORTEX-KIND:task[^]*END:VEVENT/);
  });

  test('round-trips through import, and only-future drops done undated tasks', async () => {
    const source = harness();
    await source.service.add({ kind: 'task', title: 'Order reagents', notes: 'two boxes', projectId: 'nimbus', location: 'Store room' }, by);
    const done = await source.service.add({ kind: 'task', title: 'Book the room' }, by);
    await source.service.add({ kind: 'task', title: 'Rebuttal', start: '2026-12-15T23:59', timezone: AOE }, by);
    source.clock.now = NOW + MIN;
    await source.service.update(done.id, { patch: { status: 'done' } });
    const { text } = await source.ics.exportIcs({});

    const all = harness();
    const result = await all.ics.importIcs({ text, onlyFuture: false });
    expect(result).toMatchObject({ created: 3, events: 0, tasks: 3, repeating: 0 });
    expect(result.preview).toEqual([
      { title: 'Order reagents', kind: 'task', repeating: false, action: 'create' },
      { title: 'Book the room', kind: 'task', repeating: false, action: 'create' },
      { title: 'Rebuttal', kind: 'task', start: '2026-12-15T23:59', timezone: AOE, repeating: false, action: 'create' },
    ]);
    expect(all.data().items.map((i) => [i.title, i.start, i.location, i.projectId, i.status, i.completedAt])).toEqual([
      ['Order reagents', undefined, 'Store room', 'nimbus', 'open', undefined],
      ['Book the room', undefined, undefined, undefined, 'done', NOW + MIN],
      ['Rebuttal', '2026-12-15T23:59', undefined, undefined, 'open', undefined],
    ]);
    // Re-importing matches by UID instead of duplicating.
    expect(await all.ics.importIcs({ text, onlyFuture: false })).toMatchObject({ created: 0, updated: 3, tasks: 3 });

    const future = harness();
    expect(await future.ics.importIcs({ text })).toMatchObject({ total: 3, created: 2, skipped: 1, tasks: 2 });
  });

  test('a foreign VTODO without DUE becomes an undated task; with DUE a dated one', async () => {
    const h = harness();
    const text = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VTODO', 'UID:todo-1', 'SUMMARY:Call the vendor', 'DESCRIPTION:ask about lead time', 'LOCATION:Office', 'END:VTODO',
      'BEGIN:VTODO', 'UID:todo-2', 'SUMMARY:Archive data', 'STATUS:COMPLETED', 'COMPLETED:20261201T120000Z', 'END:VTODO',
      'BEGIN:VTODO', 'UID:todo-3', 'SUMMARY:Submit form', 'DUE;VALUE=DATE:20261220', 'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n');
    const result = await h.ics.importIcs({ text, onlyFuture: false, useDefaultReminders: false });
    expect(result).toMatchObject({ total: 3, created: 3, tasks: 3, events: 0, warnings: [] });
    const [a, b, c] = h.data().items;
    expect(a).toEqual({
      id: 'ag_tk000001', kind: 'task', title: 'Call the vendor', location: 'Office', notes: 'ask about lead time', status: 'open',
      icsUid: 'todo-1', createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW,
    });
    expect(b).toMatchObject({ kind: 'task', status: 'done', completedAt: Date.parse('2026-12-01T12:00:00Z') });
    expect(c).toMatchObject({ kind: 'task', start: '2026-12-20', allDay: true });
  });
});

describe('migration of a file from before events and tasks', () => {
  // Shaped like a real agenda: AoE deadlines at 23:59, all-day milestones in other zones, a weekly
  // event with an exdate, an override, fired reminders and a wake, a done memo, and the old settings.
  const aoeDue = Date.parse('2026-12-05T11:59:00Z');
  const legacy = {
    items: [
      {
        id: 'ag_lg000001', kind: 'deadline', title: 'Conference paper', allDay: false, start: '2026-12-04T23:59', timezone: AOE,
        startAt: aoeDue, reminders: [10080, 1440, 120], status: 'open', projectId: 'nimbus',
        createdBy: { type: 'agent', sessionId: 's-old' }, reminderState: { '2026-12-04': { anchorAt: aoeDue, fired: [10080, 1440] } },
        createdAt: Date.parse('2026-11-01T00:00:00Z'), updatedAt: Date.parse('2026-11-02T00:00:00Z'),
      },
      {
        id: 'ag_lg000002', kind: 'deadline', title: 'Workshop abstract', allDay: false, start: '2026-11-20T23:59', timezone: AOE,
        startAt: Date.parse('2026-11-21T11:59:00Z'), reminders: [1440], status: 'done',
        createdBy: { type: 'user' }, reminderState: {}, createdAt: 1, updatedAt: 2,
      },
      {
        id: 'ag_lg000003', kind: 'milestone', title: 'Results announced', allDay: true, start: '2027-01-15', timezone: 'Asia/Tokyo',
        startAt: Date.parse('2027-01-14T15:00:00Z'), endAt: Date.parse('2027-01-15T15:00:00Z'), reminders: [0], status: 'open',
        createdBy: { type: 'user' }, reminderState: {}, createdAt: 3, updatedAt: 4, icsUid: 'ext-77@example.org',
      },
      {
        id: 'ag_lg000004', kind: 'milestone', title: 'Portal opens', allDay: true, start: '2027-02-01', timezone: 'Europe/Berlin',
        startAt: Date.parse('2027-01-31T23:00:00Z'), endAt: Date.parse('2027-02-01T23:00:00Z'), reminders: [1440, 0], status: 'open',
        projectId: 'orchard', createdBy: { type: 'user' }, reminderState: {}, createdAt: 5, updatedAt: 6,
      },
      {
        id: 'ag_lg000005', kind: 'event', title: 'Group meeting', allDay: false, start: '2026-11-02T10:00', end: '2026-11-02T11:00',
        timezone: DENVER, startAt: Date.parse('2026-11-02T17:00:00Z'), endAt: Date.parse('2026-11-02T18:00:00Z'), location: 'Room 2',
        reminders: [15], status: 'open', repeat: { freq: 'weekly', interval: 1, weekdays: [1] }, exdates: ['2026-11-23'],
        overrides: { '2026-12-07': { start: '2026-12-07T14:00', end: '2026-12-07T15:00', title: 'Group meeting (moved)' } },
        wake: { sessionId: 's-7' }, createdBy: { type: 'user' },
        reminderState: { '2026-12-07': { anchorAt: Date.parse('2026-12-07T21:00:00Z'), fired: [15] } }, createdAt: 7, updatedAt: 8,
      },
      {
        id: 'ag_lg000006', kind: 'memo', title: 'Renew the license', notes: 'ask finance', status: 'done', completedAt: 9,
        createdBy: { type: 'user' }, reminderState: {}, createdAt: 9, updatedAt: 9,
      },
    ],
    settings: { defaultTimezone: DENVER, defaultReminders: { event: [30], deadline: [2880, 60], milestone: [0] }, imReminders: false },
    recentFired: [
      {
        id: `ag_lg000001@2026-12-04:${aoeDue}:1440`, itemId: 'ag_lg000001', occurrence: '2026-12-04', kind: 'deadline',
        title: 'Conference paper', timezone: AOE, start: '2026-12-04T23:59', anchorAt: aoeDue, firedAt: aoeDue - 1440 * MIN, minutesBefore: 1440,
      },
      {
        id: 'ag_lg000003@2027-01-15:x:0', itemId: 'ag_lg000003', occurrence: '2027-01-15', kind: 'milestone',
        title: 'Results announced', timezone: 'Asia/Tokyo', start: '2027-01-15', anchorAt: 10, firedAt: 10, minutesBefore: 0,
      },
    ],
  };

  function withFile<T>(fn: (file: string) => Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-v2-'));
    return fn(path.join(dir, 'agenda.json')).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  }

  test('maps kinds and settings, keeps everything else, and is idempotent', () => withFile(async (file) => {
    const original = JSON.stringify(legacy, null, 2);
    fs.writeFileSync(file, original);
    const data = await new AgendaRepo({ filePath: file, timeZone: () => 'UTC' }).read();

    const [paper, abstract, results, portal, meeting, license] = legacy.items;
    expect(data.items).toEqual([
      { ...paper, kind: 'task' }, { ...abstract, kind: 'task' }, { ...results, kind: 'event' }, { ...portal, kind: 'event' },
      meeting, { ...license, kind: 'task' },
    ]);
    expect(data.settings).toEqual({ defaultTimezone: DENVER, defaultReminders: { event: [30], task: [2880, 60] }, imReminders: false });
    expect(data.recentFired.map((f) => f.kind)).toEqual(['task', 'event']);

    // Written back once, with the original kept beside it; a second read changes nothing.
    const migrated = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(migrated)).toEqual(data);
    expect(fs.readFileSync(`${file}.v1.bak`, 'utf8')).toBe(original);
    const again = await new AgendaRepo({ filePath: file, timeZone: () => 'UTC' }).read();
    expect(again).toEqual(data);
    expect(fs.readFileSync(file, 'utf8')).toBe(migrated);
    expect(fs.readFileSync(`${file}.v1.bak`, 'utf8')).toBe(original);
  }));

  test('the migrated agenda reads right: AoE tasks overdue when open, milestones never', () => withFile(async (file) => {
    fs.writeFileSync(file, JSON.stringify(legacy));
    const data = await new AgendaRepo({ filePath: file, timeZone: () => 'UTC' }).read();
    const list = listAgenda(data.items, { from: NOW - 60 * DAY, to: NOW + 90 * DAY, includeDone: true }, NOW);
    expect(list.overdue.map((o) => o.itemId)).toEqual(['ag_lg000001']);
    expect(list.occurrences.filter((o) => o.overdue).map((o) => o.itemId)).toEqual(['ag_lg000001']);
    expect(list.occurrences.find((o) => o.itemId === 'ag_lg000003')).toMatchObject({ kind: 'event', allDay: true, start: '2027-01-15' });
    expect(list.items.map((i) => i.id)).not.toContain('ag_lg000006');
  }));

  test('records that are not items are dropped; an undated record is a task only', () => withFile(async (file) => {
    fs.writeFileSync(file, JSON.stringify({
      items: [
        { id: 'ag_x1', kind: 'event', title: 'No start' },
        { id: 'ag_x2', kind: 'deadline', title: 'Zone missing', start: '2026-12-14T10:00' },
        { id: 'ag_x3', kind: 'memo', title: 'Kept', status: 'open', createdBy: { type: 'user' }, createdAt: 1, updatedAt: 1 },
        { kind: 'event', title: 'No id', start: '2026-12-14', timezone: 'UTC' },
      ],
    }));
    const data = await new AgendaRepo({ filePath: file, timeZone: () => 'UTC' }).read();
    expect(data.items).toEqual([{ id: 'ag_x3', kind: 'task', title: 'Kept', status: 'open', createdBy: { type: 'user' }, createdAt: 1, updatedAt: 1, reminderState: {} }]);
    expect(data.settings).toEqual({ defaultTimezone: 'UTC', defaultReminders: { event: [15], task: [1440, 120] }, imReminders: true });
  }));
});
