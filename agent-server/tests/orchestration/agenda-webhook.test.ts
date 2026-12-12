import { describe, expect, test } from 'vitest';
import { dated } from '../domain/agenda/_dated.js';
import type { AgendaFile } from '../../src/core/types/agenda.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAgendaService, type AgendaServiceDeps } from '../../src/domain/agenda/agenda-service.js';
import { createAgendaIcs } from '../../src/domain/agenda/agenda-ics.js';
import { coerceWall, parseOffset } from '../../src/domain/agenda/agenda-tool-args.js';
import { handleAgendaWebhook, type AgendaWebhookDeps } from '../../src/orchestration/agenda-webhook.js';

const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-11T17:00:00Z');
const CALENDAR = [
  'BEGIN:VCALENDAR', 'VERSION:2.0',
  'BEGIN:VEVENT', 'UID:seminar-1', 'SUMMARY:Seminar', 'DTSTART;TZID=America/Denver:20261216T150000', 'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

function harness() {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: DENVER, defaultReminders: { event: [15], task: [1440, 120] }, imReminders: true },
  };
  let ids = 0;
  const projects = new Set(['nimbus', 'general']);
  const serviceDeps: AgendaServiceDeps = {
    repo: {
      read: async () => data,
      mutate: async (fn) => {
        const { next, result } = fn(structuredClone(data));
        data = next;
        return result;
      },
    },
    publish: () => {},
    now: () => NOW,
    newId: () => `ag_${String(++ids).padStart(8, '0')}`,
    projectExists: (id) => projects.has(id),
  };
  const fetched: string[] = [];
  const deps: AgendaWebhookDeps = {
    service: createAgendaService(serviceDeps), ics: createAgendaIcs(serviceDeps),
    fetch: async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => CALENDAR };
    },
    now: () => NOW, projectExists: (id) => projects.has(id),
  };
  const call = (action: string, args: Record<string, unknown>) =>
    handleAgendaWebhook({ action, sessionId: 'sess-1', channel: 'web:sess-1', callerProject: 'nimbus', ...args }, deps);
  return { call, data: () => data, fetched };
}

describe('tool argument parsing', () => {
  test('wall times: loose forms and instants', () => {
    expect(coerceWall('2026-12-20 14:00', DENVER)).toBe('2026-12-20T14:00');
    expect(coerceWall('2026-12-20T14:00:30', DENVER)).toBe('2026-12-20T14:00');
    expect(coerceWall('2026-12-20T21:00:00Z', DENVER)).toBe('2026-12-20T14:00');
    expect(coerceWall('2026-12-20', DENVER)).toBe('2026-12-20');
    expect(coerceWall('next friday', DENVER)).toBeNull();
  });

  test('reminder offsets', () => {
    expect(['1d', '2h', '15m', '0m', '1h30m', '1w', '45'].map(parseOffset)).toEqual([1440, 120, 15, 0, 90, 10080, 45]);
    expect(() => parseOffset('soon')).toThrow();
  });
});

describe('/webhook/agenda', () => {
  test('add: caller project, agent author, wake, durations; reply shows local, UTC and relative time', async () => {
    const h = harness();
    const reply = await h.call('add', {
      kind: 'task', title: 'Camera-ready', start: '2026-12-12 23:59', timezone: 'Etc/GMT+12',
      reminders: ['1d', '2h'], wake_me: true,
    });
    expect(reply.success).toBe(true);
    expect(reply.data).toMatchObject({
      id: 'ag_00000001', project: 'nimbus', reminders_min: [1440, 120], wakes_session: 'sess-1',
      next: { occurrence: 'ag_00000001@2026-12-12', local: '2026-12-12 23:59 AoE', utc: '2026-12-13T11:59:00Z', when: 'in 1d 18h' },
    });
    expect(dated(h.data().items[0]).createdBy).toEqual({ type: 'agent', sessionId: 'sess-1' });
  });

  test('add from a general session files no project', async () => {
    const h = harness();
    const reply = await h.call('add', { callerProject: 'general', kind: 'event', title: 'x', start: '2026-12-20T10:00' });
    expect(reply.data).not.toHaveProperty('project');
  });

  test('list: default 14 days, repeat text, overdue, occurrence ids', async () => {
    const h = harness();
    await h.call('add', { kind: 'event', title: 'Group meeting', start: '2026-12-14T10:00', repeat: { freq: 'weekly', weekdays: ['mon', 'wed'] } });
    await h.call('add', { kind: 'task', title: 'Late form', start: '2026-12-01T12:00' });
    const reply = await h.call('list', {});
    const data = reply.data as { occurrences: Array<Record<string, unknown>>; overdue: Array<Record<string, unknown>>; now: string };
    expect(data.now).toBe('2026-12-11 10:00 America/Denver (2026-12-11T17:00:00Z)');
    expect(data.occurrences.map(o => o.id)).toEqual([
      'ag_00000001@2026-12-14', 'ag_00000001@2026-12-16', 'ag_00000001@2026-12-21', 'ag_00000001@2026-12-23',
    ]);
    expect(data.occurrences[0]).toMatchObject({ local: '2026-12-14 10:00 America/Denver', utc: '2026-12-14T17:00:00Z', repeat: 'Every Mon, Wed', when: 'in 3d' });
    expect(data.overdue).toEqual([expect.objectContaining({ id: 'ag_00000002@2026-12-01', overdue: true })]);
  });

  test('update and delete accept "<id>@<date>" and scopes', async () => {
    const h = harness();
    await h.call('add', { kind: 'task', title: 'Weekly report', start: '2026-12-18T17:00', repeat: { freq: 'weekly' } });
    expect((await h.call('update', { id: 'ag_00000001@2026-12-18', status: 'done' })).success).toBe(true);
    expect(dated(h.data().items[0]).overrides).toEqual({ '2026-12-18': { status: 'done' } });
    expect((await h.call('update', { id: 'ag_00000001', location: 'Lab', wake_me: true })).success).toBe(true);
    expect(h.data().items[0]).toMatchObject({ location: 'Lab', wake: { sessionId: 'sess-1' } });
    await h.call('update', { id: 'ag_00000001', location: '', wake_me: false });
    expect(dated(h.data().items[0]).location).toBeUndefined();
    expect(dated(h.data().items[0]).wake).toBeUndefined();
    const del = await h.call('delete', { id: 'ag_00000001@2026-12-25' });
    expect(del.data).toEqual({ deleted: 'ag_00000001', occurrence: '2026-12-25', scope: 'this' });
    expect(dated(h.data().items[0]).exdates).toEqual(['2026-12-25']);
  });

  test('errors come back as readable messages', async () => {
    const h = harness();
    expect(await h.call('add', { kind: 'event', title: 'x', start: 'tomorrow' })).toEqual({ success: false, error: expect.stringContaining('Invalid start') });
    expect(await h.call('update', { id: 'ag_nothere1', title: 'x' })).toEqual({ success: false, error: 'Agenda item not found: ag_nothere1' });
    expect(await h.call('explode', {})).toEqual({ success: false, error: 'unknown action: explode' });
  });

  test('import from a file and from a URL; export to a file', async () => {
    const h = harness();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-webhook-'));
    try {
      const source = path.join(dir, 'in.ics');
      fs.writeFileSync(source, CALENDAR);
      const dry = await h.call('import', { source, dry_run: true });
      expect(dry.data).toMatchObject({ dryRun: true, created: 1 });
      expect(h.data().items).toHaveLength(0);
      expect((await h.call('import', { source, project: 'nimbus' })).data).toMatchObject({ created: 1 });
      expect(h.data().items[0]).toMatchObject({ title: 'Seminar', projectId: 'nimbus', icsUid: 'seminar-1' });
      expect((await h.call('import', { source: 'webcal://cal.example.org/feed.ics', on_conflict: 'skip' })).data).toMatchObject({ skipped: 1 });
      expect(h.fetched).toEqual(['https://cal.example.org/feed.ics']);
      const out = path.join(dir, 'nested', 'out.ics');
      expect((await h.call('export', { path: out, project: 'nimbus' })).data).toEqual({ path: out, items: 1 });
      expect(fs.readFileSync(out, 'utf8')).toContain('UID:seminar-1');
      expect(await h.call('export', { path: 'relative.ics' })).toEqual({ success: false, error: expect.stringContaining('absolute path') });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/webhook/agenda tasks', () => {
  async function seeded() {
    const h = harness();
    await h.call('add', { kind: 'event', title: 'Sync', start: '2026-12-14 10:00' });
    await h.call('add', { kind: 'task', title: 'Order reagents', notes: 'two boxes\nfrom the usual vendor' });
    await h.call('add', { kind: 'task', title: 'Book the room', project: 'general', location: 'East wing' });
    await h.call('add', { kind: 'task', title: 'Old note' });
    await h.call('update', { id: 'ag_00000004', status: 'done' });
    await h.call('add', { kind: 'task', title: 'Submit form', start: '2026-12-15' });
    return h;
  }

  test('add without a start makes an undated task', async () => {
    const h = harness();
    const added = await h.call('add', { kind: 'task', title: 'Order reagents', notes: 'two boxes' });
    expect(added).toEqual({
      success: true,
      data: { kind: 'task', id: 'ag_00000001', title: 'Order reagents', status: 'open', created: 'now', project: 'nimbus', notes: 'two boxes', due: 'none' },
    });
    const undatedError = 'A task without a due date has no time zone, reminders, repeat or wake: set a start first';
    expect(await h.call('add', { kind: 'task', title: 'x', reminders: ['1h'] })).toEqual({ success: false, error: undatedError });
    expect(await h.call('add', { kind: 'task', title: 'x', wake_me: true, sessionId: 's-1' })).toEqual({ success: false, error: undatedError });
    expect(await h.call('add', { kind: 'event', title: 'x' })).toEqual({ success: false, error: 'An event needs a start' });
  });

  test('list puts undated tasks in their own section, filtered like the rest', async () => {
    const h = await seeded();
    const all = (await h.call('list', {})).data as Record<string, any>;
    expect(all.occurrences.map((o: any) => [o.kind, o.title])).toEqual([['event', 'Sync'], ['task', 'Submit form']]);
    // Same creation time here, so insertion order; the order itself is covered with the service.
    expect(all.undated_tasks).toEqual([
      { id: 'ag_00000002', title: 'Order reagents', status: 'open', created: 'now', project: 'nimbus', notes: 'two boxes from the usual vendor' },
      { id: 'ag_00000003', title: 'Book the room', status: 'open', created: 'now', project: 'general', location: 'East wing' },
    ]);
    const done = (await h.call('list', { include_done: true })).data as Record<string, any>;
    expect(done.undated_tasks.map((m: any) => [m.title, m.status, m.done])).toEqual([
      ['Order reagents', 'open', undefined], ['Book the room', 'open', undefined], ['Old note', 'done', 'now'],
    ]);
    const nimbus = (await h.call('list', { project: 'nimbus', query: 'vendor' })).data as Record<string, any>;
    expect(nimbus.undated_tasks.map((m: any) => m.title)).toEqual(['Order reagents']);
  });

  test('kind "task" lists dated and undated tasks; "event" leaves tasks out', async () => {
    const h = await seeded();
    const tasks = (await h.call('list', { kind: 'task' })).data as Record<string, any>;
    expect(Object.keys(tasks)).toEqual(['now', 'occurrences', 'undated_tasks']);
    expect(tasks.occurrences.map((o: any) => o.title)).toEqual(['Submit form']);
    expect(tasks.undated_tasks).toHaveLength(2);
    const events = (await h.call('list', { kind: 'event' })).data as Record<string, any>;
    expect(Object.keys(events)).toEqual(['now', 'occurrences']);
    const none = harness();
    expect(Object.keys((await none.call('list', {})).data as object)).toEqual(['now', 'occurrences']);
    expect((await none.call('list', { kind: 'task' })).data).toMatchObject({ undated_tasks: [] });
  });

  test('update: an event becomes a task, start null makes it undated, a start dates it again', async () => {
    const h = harness();
    await h.call('add', { kind: 'event', title: 'Sync', start: '2026-12-14 10:00', end: '2026-12-14 11:00', wake_me: true, sessionId: 's-1' });
    const task = await h.call('update', { id: 'ag_00000001', kind: 'task' });
    expect(task.data).toMatchObject({ kind: 'task', start: '2026-12-14T10:00', status: 'open' });
    expect(task.data).not.toHaveProperty('end');
    const undated = await h.call('update', { id: 'ag_00000001', start: null });
    expect(undated.data).toMatchObject({ kind: 'task', title: 'Sync', status: 'open', due: 'none' });
    expect(h.data().items[0]).not.toHaveProperty('wake');
    expect((await h.call('update', { id: 'ag_00000001', start: '' })).success).toBe(true);
    const back = await h.call('update', { id: 'ag_00000001', start: '2026-12-20 17:00' });
    expect(back.data).toMatchObject({ kind: 'task', start: '2026-12-20T17:00', timezone: DENVER, reminders_min: [1440, 120] });
  });
});
