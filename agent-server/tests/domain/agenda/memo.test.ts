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
import { toItemInfo } from '../../../src/domain/agenda/agenda-view.js';
import { serializeIcs } from '../../../src/domain/agenda/ics-export.js';
import { createReminderEngine } from '../../../src/domain/agenda/reminder-engine.js';
import { planReminders } from '../../../src/domain/agenda/reminder-plan.js';
import { AgendaRepo } from '../../../src/store/agenda-repo.js';
import { timed } from './_timed.js';

setLocale('en');
const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-11T17:00:00Z');
const MIN = 60_000;
const by = { createdBy: { type: 'user' as const } };

function harness() {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: DENVER, defaultReminders: { event: [15], deadline: [1440, 120], milestone: [0] }, imReminders: true },
  };
  let ids = 0;
  const clock = { now: NOW };
  const events: CortexEventInput[] = [];
  const deps: AgendaServiceDeps = {
    repo: { read: async () => data, mutate: async (fn) => { const { next, result } = fn(structuredClone(data)); data = next; return result; } },
    publish: (e) => events.push(e), now: () => clock.now,
    newId: () => `ag_me${String(++ids).padStart(6, '0')}`, projectExists: (id) => id === 'nimbus' || id === 'orchard',
  };
  return { service: createAgendaService(deps), ics: createAgendaIcs(deps), data: () => data, clock, events };
}

async function errorOf(p: Promise<unknown>): Promise<string | null> {
  const err = await p.then(() => null, (e) => e);
  return err instanceof AgendaError ? `${err.code}: ${err.message}` : null;
}

const MEMO_TIME = 'invalid-args: A memo has no time, time zone, reminders, repeat, location or wake';

describe('memo validation', () => {
  test('a memo stores only its text, project and state', async () => {
    const h = harness();
    const m = await h.service.add({ kind: 'memo', title: ' Order reagents ', projectId: 'nimbus', notes: 'two boxes' }, by);
    expect(m).toEqual({
      id: 'ag_me000001', kind: 'memo', title: 'Order reagents', projectId: 'nimbus', notes: 'two boxes', status: 'open',
      createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW,
    });
    expect(h.events).toEqual([{ type: 'agenda.changed', projectId: 'nimbus' }]);
    expect(toItemInfo(m)).toEqual({
      id: 'ag_me000001', kind: 'memo', title: 'Order reagents', projectId: 'nimbus', notes: 'two boxes', status: 'open',
      createdBy: { type: 'user' }, createdAt: NOW, updatedAt: NOW, allDay: false, reminders: [],
    });
  });

  test('time fields on a memo are rejected; empty ones are not', async () => {
    const h = harness();
    const memo = { kind: 'memo' as const, title: 'Note' };
    for (const extra of [
      { start: '2026-12-14' }, { timezone: 'UTC' }, { reminders: [15] }, { allDay: true }, { location: 'Lab' },
      { end: '2026-12-15' }, { repeat: { freq: 'daily' as const, interval: 1 } },
    ]) {
      expect(await errorOf(h.service.add({ ...memo, ...extra }, by))).toBe(MEMO_TIME);
    }
    expect(await errorOf(h.service.add(memo, { ...by, wake: { sessionId: 's-1' } }))).toBe(MEMO_TIME);
    const ok = await h.service.add({ ...memo, allDay: false, reminders: [], location: '', end: null, repeat: null }, by);
    expect(ok.kind).toBe('memo');
    expect(await errorOf(h.service.update(ok.id, { patch: { start: '2026-12-14T10:00' } }))).toBe(MEMO_TIME);
    expect(await errorOf(h.service.update(ok.id, { patch: { wake: { sessionId: 's-1' } } }))).toBe(MEMO_TIME);
  });

  test('every other kind still needs a start', async () => {
    const h = harness();
    expect(await errorOf(h.service.add({ kind: 'event', title: 'Sync' }, by))).toMatch(/^invalid-args: Invalid start/);
  });

  test('done sets completedAt, reopening clears it', async () => {
    const h = harness();
    const m = await h.service.add({ kind: 'memo', title: 'Note' }, by);
    h.clock.now = NOW + 5 * MIN;
    const done = await h.service.update(m.id, { patch: { status: 'done' } });
    expect(done).toMatchObject({ status: 'done', completedAt: NOW + 5 * MIN });
    expect(toItemInfo(done).completedAt).toBe(NOW + 5 * MIN);
    h.clock.now = NOW + 9 * MIN;
    expect(await h.service.update(m.id, { patch: { status: 'done' } })).toMatchObject({ completedAt: NOW + 5 * MIN });
    const open = await h.service.update(m.id, { patch: { status: 'open' } });
    expect(open.status).toBe('open');
    expect('completedAt' in open).toBe(false);
  });
});

describe('kind conversion', () => {
  test('an event becomes a memo: every time field and the wake go', async () => {
    const h = harness();
    const ev = await h.service.add({
      kind: 'event', title: 'Sync', start: '2026-12-14T10:00', end: '2026-12-14T11:00', location: 'Lab', notes: 'agenda', projectId: 'nimbus',
    }, { ...by, wake: { sessionId: 's-1' } });
    // A form may send its time fields along with the kind; they are dropped, not rejected.
    const m = await h.service.update(ev.id, { patch: { kind: 'memo', start: '2026-12-14T10:00', timezone: DENVER } });
    expect(m).toEqual({
      id: ev.id, kind: 'memo', title: 'Sync', projectId: 'nimbus', notes: 'agenda', status: 'open',
      createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW,
    });
  });

  test('a done deadline becomes a done memo', async () => {
    const h = harness();
    const d = await h.service.add({ kind: 'deadline', title: 'Form', start: '2026-12-20' }, by);
    await h.service.update(d.id, { patch: { status: 'done' } });
    h.clock.now = NOW + MIN;
    expect(await h.service.update(d.id, { patch: { kind: 'memo' } })).toMatchObject({ kind: 'memo', status: 'done', completedAt: NOW + MIN });
  });

  test('a series becomes a memo only with scope all', async () => {
    const h = harness();
    const s = await h.service.add({ kind: 'event', title: 'Weekly', start: '2026-12-14T10:00', repeat: { freq: 'weekly', interval: 1 } }, by);
    await h.service.remove(s.id, '2026-12-21');
    const scopeErr = 'invalid-args: A repeating item turns into a memo only as a whole series: use scope "all"';
    expect(await errorOf(h.service.update(s.id, { occurrence: '2026-12-28', patch: { kind: 'memo' } }))).toBe(scopeErr);
    expect(await errorOf(h.service.update(s.id, { occurrence: '2026-12-28', scope: 'following', patch: { kind: 'memo' } }))).toBe(scopeErr);
    const m = await h.service.update(s.id, { occurrence: '2026-12-28', scope: 'all', patch: { kind: 'memo' } });
    expect(Object.keys(m).sort()).toEqual(['createdAt', 'createdBy', 'id', 'kind', 'reminderState', 'status', 'title', 'updatedAt']);
    expect(h.data().items).toHaveLength(1);
  });

  test('a memo becomes a timed item given a start, with the default zone and reminders', async () => {
    const h = harness();
    const m = await h.service.add({ kind: 'memo', title: 'Submit', notes: 'portal', projectId: 'nimbus' }, by);
    expect(await errorOf(h.service.update(m.id, { patch: { kind: 'deadline' } }))).toMatch(/^invalid-args: Invalid start/);
    const d = timed(await h.service.update(m.id, { patch: { kind: 'deadline', start: '2026-12-20T17:00' } }));
    expect(d).toMatchObject({
      kind: 'deadline', title: 'Submit', notes: 'portal', projectId: 'nimbus', allDay: false, start: '2026-12-20T17:00',
      timezone: DENVER, reminders: [1440, 120], startAt: Date.parse('2026-12-21T00:00:00Z'), status: 'open',
    });
    expect(await h.service.update(m.id, { patch: { kind: 'memo' } })).toMatchObject({ kind: 'memo', notes: 'portal' });
    const ms = timed(await h.service.update(m.id, { patch: { kind: 'milestone', start: '2026-12-14', timezone: 'UTC', reminders: [60] } }));
    expect(ms).toMatchObject({ kind: 'milestone', allDay: true, timezone: 'UTC', reminders: [60] });
  });

  test('a done memo stays done only as a single deadline', async () => {
    const h = harness();
    const a = await h.service.add({ kind: 'memo', title: 'A' }, by);
    const b = await h.service.add({ kind: 'memo', title: 'B' }, by);
    await h.service.update(a.id, { patch: { status: 'done' } });
    await h.service.update(b.id, { patch: { status: 'done' } });
    const d = timed(await h.service.update(a.id, { patch: { kind: 'deadline', start: '2026-12-20' } }));
    expect(d.status).toBe('done');
    expect('completedAt' in d).toBe(false);
    expect((await h.service.update(b.id, { patch: { kind: 'event', start: '2026-12-20' } })).status).toBe('open');
  });
});

describe('agenda.memos and the calendar views', () => {
  async function seed() {
    const h = harness();
    const add = async (title: string, over: Partial<Parameters<typeof h.service.add>[0]> = {}) => {
      h.clock.now += MIN;
      return h.service.add({ kind: 'memo', title, ...over }, by);
    };
    const a = await add('Order reagents', { projectId: 'nimbus' });
    const b = await add('Read the draft', { notes: 'section 3 figures' });
    const c = await add('Book the room', { projectId: 'orchard' });
    const d = await add('Reply to reviewers', { projectId: 'nimbus' });
    h.clock.now += MIN;
    await h.service.update(a.id, { patch: { status: 'done' } });
    h.clock.now += MIN;
    await h.service.update(c.id, { patch: { status: 'done' } });
    await h.service.add({ kind: 'deadline', title: 'Report', start: '2026-12-01T17:00', projectId: 'nimbus' }, by);
    return { h, a, b, c, d };
  }

  test('open newest first, then done by completion, newest first', async () => {
    const { h, a, b, c, d } = await seed();
    const ids = async (q: Parameters<typeof h.service.memos>[0]) => (await h.service.memos(q)).map((m) => m.id);
    expect(await ids({})).toEqual([d.id, b.id]);
    expect(await ids({ includeDone: true })).toEqual([d.id, b.id, c.id, a.id]);
    expect(await ids({ includeDone: true, projectId: 'nimbus' })).toEqual([d.id, a.id]);
    expect(await ids({ query: 'FIGURES' })).toEqual([b.id]);
  });

  test('memos never reach occurrences, overdue or items of agenda.list', async () => {
    const { h } = await seed();
    const all = await h.service.list({ from: NOW - 30 * 86_400_000, to: NOW + 30 * 86_400_000, includeDone: true });
    expect(all.occurrences.map((o) => o.kind)).toEqual(['deadline']);
    expect(all.overdue.map((o) => o.kind)).toEqual(['deadline']);
    expect(all.items.map((i) => i.kind)).toEqual(['deadline']);
    const memoKind = await h.service.list({ from: NOW - 30 * 86_400_000, to: NOW + 30 * 86_400_000, kind: 'memo' });
    expect(memoKind).toEqual({ occurrences: [], items: [], overdue: [] });
  });
});

describe('the reminder engine ignores memos', () => {
  test('planning skips them and writes nothing for them', async () => {
    const h = harness();
    const memo = await h.service.add({ kind: 'memo', title: 'Note' }, by);
    const ev = await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-11T10:15' }, by);
    const plan = planReminders(h.data().items, NOW);
    expect(plan.fired.map((f) => f.item.id)).toEqual([ev.id]);
    expect([...plan.states.keys()]).toEqual([ev.id]);
    expect(planReminders([memo], NOW)).toEqual({ states: new Map(), fired: [], nextDueAt: null });
  });

  test('a pass over a memo-only agenda neither fires nor writes', async () => {
    const h = harness();
    await h.service.add({ kind: 'memo', title: 'Note' }, by);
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

describe('memo ICS', () => {
  const memoItem = (over: Partial<AgendaItem> = {}): AgendaItem => ({
    id: 'ag_me000009', kind: 'memo', title: 'Order reagents', notes: 'two boxes', projectId: 'nimbus', status: 'open',
    createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW, ...over,
  } as AgendaItem);

  test('exports a VTODO with no DTSTART or DUE', () => {
    const text = serializeIcs([memoItem(), memoItem({ id: 'ag_me000010', title: 'Done one', status: 'done', completedAt: Date.parse('2026-12-10T08:30:00Z') } as Partial<AgendaItem>)], NOW);
    const todos = text.split('BEGIN:VTODO').slice(1).map((t) => t.split('END:VTODO')[0]);
    expect(todos).toHaveLength(2);
    expect(todos[0]).toBe([
      '', 'UID:ag_me000009@cortex', 'DTSTAMP:20261211T170000Z', 'SUMMARY:Order reagents', 'DESCRIPTION:two boxes',
      'CATEGORIES:nimbus', 'X-CORTEX-PROJECT:nimbus', 'X-CORTEX-KIND:memo', '',
    ].join('\r\n'));
    expect(todos[1]).toContain('STATUS:COMPLETED\r\nCOMPLETED:20261210T083000Z');
    expect(text).not.toMatch(/DTSTART|DUE/);
  });

  test('round-trips through import, and only-future drops done memos', async () => {
    const source = harness();
    const open = await source.service.add({ kind: 'memo', title: 'Order reagents', notes: 'two boxes', projectId: 'nimbus' }, by);
    const done = await source.service.add({ kind: 'memo', title: 'Book the room' }, by);
    source.clock.now = NOW + MIN;
    await source.service.update(done.id, { patch: { status: 'done' } });
    const { text } = await source.ics.exportIcs({});

    const all = harness();
    const result = await all.ics.importIcs({ text, onlyFuture: false });
    expect(result).toMatchObject({ created: 2, events: 0, deadlines: 0, milestones: 0, memos: 2, repeating: 0 });
    expect(result.preview).toEqual([
      { title: 'Order reagents', kind: 'memo', repeating: false, action: 'create' },
      { title: 'Book the room', kind: 'memo', repeating: false, action: 'create' },
    ]);
    expect(all.data().items.map((i) => [i.kind, i.title, i.notes, i.projectId, i.status, i.kind === 'memo' ? i.completedAt : null])).toEqual([
      ['memo', 'Order reagents', 'two boxes', 'nimbus', 'open', undefined],
      ['memo', 'Book the room', undefined, undefined, 'done', NOW + MIN],
    ]);
    // Re-importing matches by UID instead of duplicating.
    expect(await all.ics.importIcs({ text, onlyFuture: false })).toMatchObject({ created: 0, updated: 2, memos: 2 });

    const future = harness();
    expect(await future.ics.importIcs({ text })).toMatchObject({ total: 2, created: 1, skipped: 1, memos: 1 });
    expect(future.data().items.map((i) => i.title)).toEqual([open.title]);
  });

  test('a foreign VTODO without DUE becomes a memo; with DUE it stays a deadline', async () => {
    const h = harness();
    const text = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VTODO', 'UID:todo-1', 'SUMMARY:Call the vendor', 'DESCRIPTION:ask about lead time', 'LOCATION:Office', 'END:VTODO',
      'BEGIN:VTODO', 'UID:todo-2', 'SUMMARY:Archive data', 'STATUS:COMPLETED', 'COMPLETED:20261201T120000Z', 'END:VTODO',
      'BEGIN:VTODO', 'UID:todo-3', 'SUMMARY:Submit form', 'DUE;VALUE=DATE:20261220', 'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n');
    const result = await h.ics.importIcs({ text, onlyFuture: false, useDefaultReminders: false });
    expect(result).toMatchObject({ total: 3, created: 3, memos: 2, deadlines: 1, warnings: [] });
    const [a, b, c] = h.data().items;
    expect(a).toEqual({
      id: 'ag_me000001', kind: 'memo', title: 'Call the vendor', notes: 'ask about lead time', status: 'open', icsUid: 'todo-1',
      createdBy: { type: 'user' }, reminderState: {}, createdAt: NOW, updatedAt: NOW,
    });
    expect(b).toMatchObject({ kind: 'memo', status: 'done', completedAt: Date.parse('2026-12-01T12:00:00Z') });
    expect(c).toMatchObject({ kind: 'deadline', start: '2026-12-20', allDay: true });
  });
});

describe('migrate', () => {
  test('an older file keeps its items, and memo records without a start survive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-memo-'));
    try {
      const file = path.join(dir, 'agenda.json');
      const event = {
        id: 'ag_old00001', kind: 'event', title: 'Sync', allDay: false, start: '2026-12-14T10:00', timezone: DENVER, startAt: 0,
        reminders: [15], status: 'open', createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0,
      };
      const memo = { id: 'ag_old00002', kind: 'memo', title: 'Note', status: 'open', createdBy: { type: 'user' }, reminderState: {}, createdAt: 0, updatedAt: 0 };
      const broken = { id: 'ag_old00003', kind: 'event', title: 'No start' };
      fs.writeFileSync(file, JSON.stringify({
        items: [event, memo, broken], recentFired: [],
        settings: { defaultTimezone: 'Asia/Tokyo', defaultReminders: { event: [30], deadline: [60] }, imReminders: false },
      }));
      const data = await new AgendaRepo({ filePath: file, timeZone: () => 'UTC' }).read();
      expect(data.items).toEqual([{ ...event, reminderState: {} }, memo]);
      expect(data.settings.defaultReminders).toEqual({ event: [30], deadline: [60], milestone: [0] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
