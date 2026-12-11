import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AgendaFile, AgendaItem, AgendaReminderFired, AgendaTimedItem } from '../../../src/core/types/agenda.js';
import type { CortexEventInput } from '../../../src/events/index.js';
import { createReminderEngine, MAX_DELAY_MS } from '../../../src/domain/agenda/reminder-engine.js';
import { planReminders } from '../../../src/domain/agenda/reminder-plan.js';
import { timingOf } from '../../../src/domain/agenda/recurrence.js';

const UTC = 'UTC';
const MIN = 60_000;
const T0 = Date.parse('2026-12-14T10:00:00Z');

function item(over: Partial<AgendaTimedItem>): AgendaTimedItem {
  const base: AgendaTimedItem = {
    id: 'ag_rem00001', kind: 'event', title: 'Sync', allDay: false, start: '2026-12-14T10:00', timezone: UTC,
    startAt: 0, reminders: [15], status: 'open', createdBy: { type: 'user' }, reminderState: {}, createdAt: 0, updatedAt: 0,
    ...over,
  };
  base.startAt = timingOf(base, base.start, base.end).startAt;
  return base;
}

function harness(items: AgendaItem[], start: number) {
  let data: AgendaFile = { items, recentFired: [], settings: { defaultTimezone: UTC, defaultReminders: { event: [15], deadline: [1440], milestone: [0] }, imReminders: true } };
  const clock = { now: start };
  const published: CortexEventInput[] = [];
  const delivered: AgendaReminderFired[] = [];
  let writes = 0;
  let onChange: () => void = () => {};
  const engine = createReminderEngine({
    repo: {
      read: async () => data,
      mutate: async (fn) => {
        writes += 1;
        const { next, result } = fn(structuredClone(data));
        data = next;
        return result;
      },
    },
    now: () => clock.now,
    publish: (e) => published.push(e),
    deliver: async (fired) => { delivered.push(fired); },
    subscribe: (cb) => { onChange = cb; return () => { onChange = () => {}; }; },
  });
  return {
    engine, clock, published, delivered,
    data: () => data, writes: () => writes,
    setItems: (next: AgendaItem[]) => { data = { ...data, items: next }; onChange(); },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('planReminders', () => {
  test('nothing due yet: no fire, next due is the earliest offset', () => {
    const plan = planReminders([item({ reminders: [15, 60] })], T0 - 2 * 60 * MIN);
    expect(plan.fired).toHaveLength(0);
    expect(plan.nextDueAt).toBe(T0 - 60 * MIN);
  });

  test('several offsets due in one pass coalesce into one reminder worded by the time left', () => {
    const plan = planReminders([item({ reminders: [1440, 60, 15] })], T0 - 30 * MIN);
    expect(plan.fired).toHaveLength(1);
    expect(plan.fired[0].fired).toMatchObject({ minutesBefore: 30, id: `ag_rem00001@2026-12-14:${T0}:60` });
    expect(plan.states.get('ag_rem00001')!['2026-12-14'].fired.sort()).toEqual([1440, 60].sort());
    expect(plan.nextDueAt).toBe(T0 - 15 * MIN);
  });

  test('anchor passed under ten minutes ago still fires, as "now"', () => {
    const plan = planReminders([item({ reminders: [15] })], T0 + 5 * MIN);
    expect(plan.fired.map(f => f.fired.minutesBefore)).toEqual([0]);
  });

  test('anchor passed more than ten minutes ago is skipped silently', () => {
    const plan = planReminders([item({ reminders: [15] })], T0 + 11 * MIN);
    expect(plan.fired).toHaveLength(0);
  });

  test('done items and exdated occurrences never fire', () => {
    const done = item({ kind: 'deadline', status: 'done' });
    const exdated = item({ id: 'ag_rem00002', repeat: { freq: 'daily', interval: 1 }, exdates: ['2026-12-14'] });
    const plan = planReminders([done, exdated], T0 - 5 * MIN);
    expect(plan.fired).toHaveLength(0);
  });

  test('a done occurrence of a repeating deadline is skipped, the next one still fires', () => {
    const rep = item({ kind: 'deadline', repeat: { freq: 'daily', interval: 1 }, overrides: { '2026-12-14': { status: 'done' } } });
    expect(planReminders([rep], T0 - 5 * MIN).fired).toHaveLength(0);
    expect(planReminders([rep], T0 + 24 * 60 * MIN - 5 * MIN).fired.map(f => f.fired.occurrence)).toEqual(['2026-12-15']);
  });

  test('all-day items count back from 09:00 local', () => {
    const allDay = item({ allDay: true, start: '2026-12-14', reminders: [0] });
    expect(planReminders([allDay], Date.parse('2026-12-14T08:59:00Z')).fired).toHaveLength(0);
    expect(planReminders([allDay], Date.parse('2026-12-14T09:00:00Z')).fired).toHaveLength(1);
  });
});

describe('engine', () => {
  test('fires once, persists bookkeeping, and does not repeat on the next pass', async () => {
    const h = harness([item({})], T0 - 15 * MIN);
    await h.engine.runPass();
    expect(h.delivered.map(f => f.minutesBefore)).toEqual([15]);
    expect(h.published).toEqual([expect.objectContaining({ type: 'agenda.reminder', itemId: 'ag_rem00001' })]);
    expect(h.data().recentFired).toHaveLength(1);
    await h.engine.runPass();
    expect(h.delivered).toHaveLength(1);
  });

  test('a pass with nothing to do writes nothing', async () => {
    const h = harness([item({})], T0 - 5 * 60 * MIN);
    await h.engine.runPass();
    expect(h.writes()).toBe(0);
  });

  test('restart catch-up: within ten minutes fires late, beyond is dropped', async () => {
    const late = harness([item({})], T0 + 4 * MIN);
    await late.engine.runPass();
    expect(late.delivered.map(f => f.minutesBefore)).toEqual([0]);
    const stale = harness([item({})], T0 + 30 * MIN);
    await stale.engine.runPass();
    expect(stale.delivered).toHaveLength(0);
  });

  test('moving the item resets its reminders', async () => {
    const h = harness([item({})], T0 - 15 * MIN);
    await h.engine.runPass();
    const moved = item({ start: '2026-12-14T10:10', reminderState: h.data().items[0].reminderState });
    h.setItems([moved]);
    h.clock.now = T0 - 5 * MIN;
    await h.engine.runPass();
    expect(h.delivered.map(f => f.minutesBefore)).toEqual([15, 15]);
  });

  test('repeating items fire on each occurrence', async () => {
    const h = harness([item({ repeat: { freq: 'daily', interval: 1 } })], T0 - 15 * MIN);
    await h.engine.runPass();
    h.clock.now += 24 * 60 * MIN;
    await h.engine.runPass();
    expect(h.delivered.map(f => f.occurrence)).toEqual(['2026-12-14', '2026-12-15']);
  });

  test('the timer never waits longer than a minute and wakes for the next due reminder', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 - 16 * MIN);
    const h = harness([item({})], T0 - 16 * MIN);
    h.clock.now = Date.now();
    h.engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveLength(0);
    // Follow the wall clock: every timer fire re-reads now.
    for (let i = 0; i < 3 && h.delivered.length === 0; i += 1) {
      await vi.advanceTimersByTimeAsync(MAX_DELAY_MS);
      h.clock.now = Date.now();
    }
    await vi.advanceTimersByTimeAsync(MAX_DELAY_MS);
    expect(h.delivered).toHaveLength(1);
    h.engine.stop();
  });

  test('an agenda change re-arms immediately', async () => {
    vi.useFakeTimers();
    const h = harness([], T0 - 5 * MIN);
    h.engine.start();
    await vi.advanceTimersByTimeAsync(0);
    h.setItems([item({})]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toHaveLength(1);
    h.engine.stop();
  });
});
