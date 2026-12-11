import { describe, expect, test } from 'vitest';
import { timed } from './_timed.js';
import type { AgendaFile } from '../../../src/core/types/agenda.js';
import type { CortexEventInput } from '../../../src/events/index.js';
import { createAgendaService } from '../../../src/domain/agenda/agenda-service.js';
import { AgendaError } from '../../../src/domain/agenda/agenda-validate.js';

const DENVER = 'America/Denver';
const DAY = 86_400_000;

function harness(now = Date.parse('2026-12-11T17:00:00Z')) {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: DENVER, defaultReminders: { event: [15], deadline: [1440, 120], milestone: [0] }, imReminders: true },
  };
  const events: CortexEventInput[] = [];
  let ids = 0;
  const clock = { now };
  const service = createAgendaService({
    repo: {
      read: async () => structuredClone(data),
      mutate: async (fn) => {
        const draft = structuredClone(data);
        const { next, result } = fn(draft);
        data = next;
        return result;
      },
    },
    publish: (e) => events.push(e),
    now: () => clock.now,
    newId: () => `ag_${String(++ids).padStart(8, '0')}`,
    projectExists: (id) => id === 'nimbus',
  });
  return { service, events, clock, data: () => data };
}

async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(AgendaError);
  expect((err as AgendaError).code).toBe(code);
}

describe('add', () => {
  test('fills zone and reminders from settings, derives instants, publishes', async () => {
    const { service, events } = harness();
    const item = timed(await service.add({ kind: 'deadline', title: ' Report ', start: '2026-12-20T17:00', projectId: 'nimbus' }, { createdBy: { type: 'user' } }));
    expect(item).toMatchObject({ title: 'Report', timezone: DENVER, reminders: [1440, 120], allDay: false, status: 'open' });
    expect(new Date(item.startAt).toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(events).toEqual([{ type: 'agenda.changed', projectId: 'nimbus' }]);
  });

  test('a bare date makes an all-day item', async () => {
    const { service } = harness();
    const item = timed(await service.add({ kind: 'event', title: 'Offsite', start: '2026-12-20', end: '2026-12-21' }, { createdBy: { type: 'user' } }));
    expect(item.allDay).toBe(true);
    expect(item.endAt! - item.startAt).toBe(2 * DAY);
  });

  test('rejects bad input with invalid-args', async () => {
    const { service } = harness();
    const by = { createdBy: { type: 'user' as const } };
    await rejects(service.add({ kind: 'event', title: '', start: '2026-12-20T10:00' }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', timezone: 'Mars/Base' }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', end: '2026-12-20T09:00' }, by), 'invalid-args');
    await rejects(service.add({ kind: 'deadline', title: 'x', start: '2026-12-20T10:00', end: '2026-12-20T11:00' }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', reminders: [90000] }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', projectId: 'orchard' }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', repeat: { freq: 'daily', interval: 1, until: '2026-12-30', count: 3 } }, by), 'invalid-args');
    await rejects(service.add({ kind: 'event', title: 'x', start: '2026-12-20T10:00', notes: 'n'.repeat(9000) }, by), 'invalid-args');
  });
});

describe('update and remove by scope', () => {
  async function weekly(h: ReturnType<typeof harness>) {
    return h.service.add({
      kind: 'event', title: 'Group meeting', start: '2026-12-14T10:00', end: '2026-12-14T11:00',
      repeat: { freq: 'weekly', interval: 1, count: 6 },
    }, { createdBy: { type: 'user' } });
  }

  test('this: an override, keyed by the original date', async () => {
    const h = harness();
    const item = await weekly(h);
    const next = timed(await h.service.update(item.id, { occurrence: '2026-12-21', patch: { start: '2026-12-22T15:00', title: 'Moved' } }));
    expect(next.overrides).toEqual({ '2026-12-21': { start: '2026-12-22T15:00', title: 'Moved' } });
    const list = await h.service.list({ from: Date.parse('2026-12-20T00:00:00Z'), to: Date.parse('2026-12-24T00:00:00Z') });
    expect(list.occurrences.map(o => [o.occurrence, o.start, o.end, o.title])).toEqual([['2026-12-21', '2026-12-22T15:00', '2026-12-22T16:00', 'Moved']]);
  });

  test('this: series-only fields are refused unless unchanged', async () => {
    const h = harness();
    const item = await weekly(h);
    await rejects(h.service.update(item.id, { occurrence: '2026-12-21', patch: { timezone: 'UTC' } }), 'invalid-args');
    await h.service.update(item.id, { occurrence: '2026-12-21', patch: { timezone: DENVER, title: 'Same zone' } });
  });

  test('this: not an occurrence → not-found', async () => {
    const h = harness();
    const item = await weekly(h);
    await rejects(h.service.update(item.id, { occurrence: '2026-12-22', patch: { title: 'x' } }), 'not-found');
  });

  test('following: the old series ends the day before, a new series continues the count', async () => {
    const h = harness();
    const item = await weekly(h);
    const next = timed(await h.service.update(item.id, { occurrence: '2026-12-28', scope: 'following', patch: { start: '2026-12-28T14:00', end: '2026-12-28T15:00' } }));
    const old = timed(h.data().items.find(i => i.id === item.id));
    expect(old.repeat).toEqual({ freq: 'weekly', interval: 1, until: '2026-12-27' });
    expect(next.id).not.toBe(item.id);
    expect(next).toMatchObject({ start: '2026-12-28T14:00', end: '2026-12-28T15:00', repeat: { freq: 'weekly', interval: 1, count: 4 } });
    const list = await h.service.list({ from: Date.parse('2026-12-13T00:00:00Z'), to: Date.parse('2027-02-01T00:00:00Z') });
    expect(list.occurrences.map(o => o.start)).toEqual([
      '2026-12-14T10:00', '2026-12-21T10:00', '2026-12-28T14:00', '2027-01-04T14:00', '2027-01-11T14:00', '2027-01-18T14:00',
    ]);
  });

  test('following from the first occurrence edits the whole series', async () => {
    const h = harness();
    const item = await weekly(h);
    const next = timed(await h.service.update(item.id, { occurrence: '2026-12-14', scope: 'following', patch: { title: 'Renamed' } }));
    expect(next.id).toBe(item.id);
    expect(h.data().items).toHaveLength(1);
  });

  test('all: start is the series start; repeat null and empty strings clear', async () => {
    const h = harness();
    const item = await weekly(h);
    await h.service.update(item.id, { patch: { location: 'Room 1' } });
    const next = timed(await h.service.update(item.id, { occurrence: '2026-12-21', scope: 'all', patch: { start: '2026-12-14T09:00', end: '2026-12-14T10:00', location: '', repeat: null } }));
    expect(next.start).toBe('2026-12-14T09:00');
    expect(next.location).toBeUndefined();
    expect(next.repeat).toBeUndefined();
  });

  test('remove this / following / all', async () => {
    const h = harness();
    const item = await weekly(h);
    await h.service.remove(item.id, '2026-12-21');
    expect(timed(h.data().items[0]).exdates).toEqual(['2026-12-21']);
    await h.service.remove(item.id, '2027-01-04', 'following');
    expect(timed(h.data().items[0]).repeat).toEqual({ freq: 'weekly', interval: 1, until: '2027-01-03' });
    await h.service.remove(item.id, '2026-12-14', 'following');
    expect(h.data().items).toHaveLength(0);
  });

  test('status: a single deadline toggles, a repeating one needs its occurrence, events refuse', async () => {
    const h = harness();
    const by = { createdBy: { type: 'user' as const } };
    const single = timed(await h.service.add({ kind: 'deadline', title: 'Paper', start: '2026-12-20T23:59' }, by));
    expect((await h.service.update(single.id, { patch: { status: 'done' } })).status).toBe('done');
    const rep = timed(await h.service.add({ kind: 'deadline', title: 'Weekly report', start: '2026-12-18T17:00', repeat: { freq: 'weekly', interval: 1 } }, by));
    await rejects(h.service.update(rep.id, { patch: { status: 'done' } }), 'invalid-args');
    const done = timed(await h.service.update(rep.id, { occurrence: '2026-12-18', patch: { status: 'done' } }));
    expect(done.overrides).toEqual({ '2026-12-18': { status: 'done' } });
    const ev = await weekly(h);
    await rejects(h.service.update(ev.id, { occurrence: '2026-12-14', patch: { status: 'done' } }), 'invalid-args');
  });

  test('missing id → not-found', async () => {
    const h = harness();
    await rejects(h.service.update('ag_missing0', { patch: { title: 'x' } }), 'not-found');
    await rejects(h.service.remove('ag_missing0'), 'not-found');
  });
});

describe('list', () => {
  test('includes overdue open deadlines regardless of range and hides done unless asked', async () => {
    const h = harness();
    const by = { createdBy: { type: 'user' as const } };
    const late = timed(await h.service.add({ kind: 'deadline', title: 'Late', start: '2026-12-01T12:00' }, by));
    const done = timed(await h.service.add({ kind: 'deadline', title: 'Done', start: '2026-12-12T12:00' }, by));
    await h.service.update(done.id, { patch: { status: 'done' } });
    const from = Date.parse('2026-12-11T00:00:00Z');
    const list = await h.service.list({ from, to: from + 14 * DAY });
    expect(list.occurrences).toHaveLength(0);
    expect(list.overdue.map(o => [o.itemId, o.overdue])).toEqual([[late.id, true]]);
    expect(list.items.map(i => i.id)).toEqual([late.id]);
    const withDone = await h.service.list({ from, to: from + 14 * DAY, includeDone: true });
    expect(withDone.occurrences.map(o => o.title)).toEqual(['Done']);
  });

  test('an all-day deadline is overdue only after its date ends', async () => {
    const h = harness(Date.parse('2026-12-11T20:00:00Z'));
    const item = timed(await h.service.add({ kind: 'deadline', title: 'Today', start: '2026-12-11' }, { createdBy: { type: 'user' } }));
    expect((await h.service.list({ from: 0, to: 1 })).overdue).toHaveLength(0);
    h.clock.now = Date.parse('2026-12-12T08:00:00Z');
    expect((await h.service.list({ from: 0, to: 1 })).overdue.map(o => o.itemId)).toEqual([item.id]);
  });

  test('repeatText is rendered for series', async () => {
    const h = harness();
    await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-14T10:00', repeat: { freq: 'weekly', interval: 1, weekdays: [1, 3] } }, { createdBy: { type: 'user' } });
    const list = await h.service.list({ from: Date.parse('2026-12-13T00:00:00Z'), to: Date.parse('2026-12-20T00:00:00Z') });
    expect(list.items[0].repeatText).toBe('Every Mon, Wed');
    expect(list.items[0]).not.toHaveProperty('reminderState');
  });
});

describe('settings and projects', () => {
  test('updateSettings validates and keeps unspecified fields', async () => {
    const h = harness();
    const next = await h.service.updateSettings({ defaultReminders: { event: [30, 5] }, imReminders: false });
    expect(next).toEqual({ defaultTimezone: DENVER, defaultReminders: { event: [30, 5], deadline: [1440, 120], milestone: [0] }, imReminders: false });
    await rejects(h.service.updateSettings({ defaultTimezone: 'Nowhere/City' }), 'invalid-args');
  });

  test('clearProject unfiles items and keeps them', async () => {
    const h = harness();
    await h.service.add({ kind: 'event', title: 'Sync', start: '2026-12-14T10:00', projectId: 'nimbus' }, { createdBy: { type: 'user' } });
    expect(await h.service.clearProject('nimbus')).toBe(1);
    expect(timed(h.data().items[0]).projectId).toBeUndefined();
  });
});
