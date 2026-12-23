import { test, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import assert from 'node:assert/strict';

const hookBus = vi.hoisted(() => ({
  emitCortexEvent: vi.fn(),
}));

vi.mock('@core/hook-bus.js', () => ({
  emitCortexEvent: hookBus.emitCortexEvent,
}));
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Scheduler } from '../../../src/domain/scheduling/scheduler.js';
import { normalizeScheduleSpec } from '../../../src/domain/scheduling/schedule-spec.js';
import { getDefaultSelection } from '../../../src/domain/agents/models.js';
import { SCHEDULES_FILE } from '../../../src/store/schedule-repo.js';
import { DEFAULT_SELECTION, OTHER_SELECTION, seedScheduleModels } from './selection-fixture.js';

// Tripwire: if any test accidentally binds Scheduler/ScheduleRepo to the production
// schedules.json (rather than a tempdir), the stale entries leak and the daemon
// fires them forever (see ISS-CS-005). Snapshot the live task-ID set at suite start
// and assert it's unchanged at suite end; lastRun/nextRun rewrites by the daemon are
// ignored because task IDs don't change.
function snapshotProductionTaskIds(): string {
  try {
    const data = JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
    return (data.tasks ?? []).map((t: { id: string }) => t.id).sort().join(',');
  } catch {
    return '';
  }
}

let productionTaskIdSnapshot = '';
beforeAll(() => {
  productionTaskIdSnapshot = snapshotProductionTaskIds();
  seedScheduleModels();
});
beforeEach(() => {
  hookBus.emitCortexEvent.mockReset();
  hookBus.emitCortexEvent.mockResolvedValue([]);
});
afterAll(() => {
  const current = snapshotProductionTaskIds();
  if (current !== productionTaskIdSnapshot) {
    throw new Error(
      `TEST POLLUTION: production ${SCHEDULES_FILE} task IDs changed during the test run. ` +
      `before=[${productionTaskIdSnapshot}] after=[${current}]. ` +
      `Some test constructed Scheduler/ScheduleRepo without a tempdir schedulesFile.`,
    );
  }
});

function withTempSchedules(testFn) {
  return async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-test-'));
    const schedulesFile = path.join(tempDir, 'schedules.json');
    fs.writeFileSync(schedulesFile, JSON.stringify({
      tasks: [
        {
          id: 'int1',
          type: 'interval',
          intervalMs: 3600000,
          message: 'interval task',
          projectId: 'project-one',
          selection: DEFAULT_SELECTION,
          lastRun: 100,
          nextRun: 200,
          createdAt: 50,
        },
        {
          id: 'daily1',
          type: 'daily',
          time: '09:00',
          message: 'daily task',
          projectId: 'project-two',
          selection: DEFAULT_SELECTION,
          lastRun: 100,
          nextRun: 300,
          createdAt: 60,
        },
      ],
    }, null, 2));

    const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: false });
    try {
      await testFn({ tempDir, schedulesFile, scheduler });
    } finally {
      scheduler.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

test('scheduler add materializes the default selection when null or omitted', withTempSchedules(async ({ scheduler }) => {
  for (const selection of [null, undefined]) {
    const task = await scheduler.add(normalizeScheduleSpec({
      type: 'interval', interval: 60000, message: 'default selection task', selection,
    }));
    assert.deepEqual(task.selection, getDefaultSelection());
    assert.deepEqual((await scheduler.get(task.id))!.selection, getDefaultSelection());
  }
}));

test('scheduler add snapshots the explicit selection and fires it unchanged', withTempSchedules(async ({ scheduler }) => {
  const selection = { ...OTHER_SELECTION };
  const task = await scheduler.add(normalizeScheduleSpec({
    type: 'interval', interval: 60000, message: 'explicit selection task', selection,
  }));
  selection.thinking = 'low';
  assert.deepEqual((await scheduler.get(task.id))!.selection, OTHER_SELECTION);
  const runner = vi.fn(async (_input: { selection: unknown }) => {});
  scheduler.runner = runner;
  await scheduler._runTask(task);
  assert.deepEqual(runner.mock.calls[0][0].selection, OTHER_SELECTION);
}));

test('a default change never changes an already-created schedule selection', withTempSchedules(async ({ scheduler }) => {
  const task = await scheduler.add(normalizeScheduleSpec({ type: 'once', delay: '1h', message: 'snapshot' }));
  const runner = vi.fn(async (_input: { selection: unknown }) => {});
  scheduler.runner = runner;
  try {
    seedScheduleModels(OTHER_SELECTION);
    await scheduler._runTask((await scheduler.get(task.id))!);
    assert.deepEqual(runner.mock.calls[0][0].selection, DEFAULT_SELECTION);
    const next = await scheduler.add(normalizeScheduleSpec({ type: 'once', delay: '1h', message: 'new default' }));
    assert.deepEqual(next.selection, OTHER_SELECTION);
  } finally {
    seedScheduleModels();
  }
}));

test('hot reload re-arms a schedule when any selection field changes', withTempSchedules(async ({ scheduler, schedulesFile }) => {
  const task = await scheduler.add(normalizeScheduleSpec({ type: 'interval', interval: '1h', message: 'selection changes' }));
  const changes = [
    { ...DEFAULT_SELECTION, thinking: 'low' },
    { ...DEFAULT_SELECTION, model: 'sonnet' },
    { ...DEFAULT_SELECTION, connection: 'api' },
    OTHER_SELECTION,
    { ...OTHER_SELECTION, provider: 'other' },
  ];
  for (const selection of changes) {
    const timer = scheduler.timers.get(task.id);
    fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [{ ...task, selection }] }));
    await scheduler._hotReload();
    assert.notEqual(scheduler.timers.get(task.id), timer);
    assert.deepEqual((await scheduler.get(task.id))!.selection, selection);
  }
}));

test('scheduler run resolves tasks without selection to the default', withTempSchedules(async ({ scheduler }) => {
  const calls = [];
  scheduler.runner = async (payload) => { calls.push(payload); };

  await scheduler._runTask({
    id: 'legacy1',
    type: 'interval',
    intervalMs: 60000,
    message: 'missing selection',
    projectId: 'legacy-one',
    createdAt: 1,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].selection, getDefaultSelection());
}));

test('scheduler skips an unregistered dispatch type instead of falling through to the LLM runner', withTempSchedules(async ({ scheduler }) => {
  const calls = [];
  scheduler.runner = async (payload) => { calls.push(payload); };

  await scheduler._runTask({
    id: 'retired-job',
    type: 'interval',
    intervalMs: 60_000,
    message: 'retired programmatic job',
    dispatchType: 'task-archive',
    projectId: 'general',
    selection: DEFAULT_SELECTION,
    createdAt: 1,
  });

  assert.equal(calls.length, 0);
  assert.equal(hookBus.emitCortexEvent.mock.calls.length, 0);
}));

test('scheduler emits cortex:schedule.fired for a registered dispatch type', withTempSchedules(async ({ scheduler }) => {
  const handled = [];
  scheduler.programmaticHandlers['digest-job'] = async (payload) => { handled.push(payload); };

  await scheduler._runTask({
    id: 'digest-1',
    type: 'interval',
    intervalMs: 60_000,
    message: 'nightly digest',
    dispatchType: 'digest-job',
    projectId: 'general',
    createdAt: 1,
  });

  assert.equal(handled.length, 1);
  assert.deepEqual(hookBus.emitCortexEvent.mock.calls, [[
    'cortex:schedule.fired',
    { scheduleId: 'digest-1', name: 'digest-1', project: 'general' },
  ]]);
}));

test('schedule updates reject built-in job dispatch types', withTempSchedules(async ({ scheduler }) => {
  await assert.rejects(
    () => scheduler.update('int1', { dispatchType: 'memory-index-regen' }),
    /built-in job.*memory-index-regen/i,
  );
  assert.equal((await scheduler.get('int1')).dispatchType, undefined);
}));

test('scheduler run emits cortex:schedule.fired with matcher payload keys', withTempSchedules(async ({ scheduler }) => {
  const calls = [];
  scheduler.runner = async (payload) => { calls.push(payload); };

  await scheduler._runTask({
    id: 'schedule-1',
    type: 'interval',
    intervalMs: 60000,
    message: 'refresh project index',
    projectId: 'atlas',
    selection: DEFAULT_SELECTION,
    createdAt: 1,
  });

  assert.deepEqual(hookBus.emitCortexEvent.mock.calls, [[
    'cortex:schedule.fired',
    { scheduleId: 'schedule-1', name: 'schedule-1', project: 'atlas' },
  ]]);
  assert.equal(calls.length, 1);
}));

test('scheduler run continues when the schedule hook rejects', withTempSchedules(async ({ scheduler }) => {
  const calls = [];
  scheduler.runner = async (payload) => { calls.push(payload); };
  hookBus.emitCortexEvent.mockRejectedValueOnce(new Error('hook failed'));

  await scheduler._runTask({
    id: 'schedule-2',
    type: 'once',
    message: 'send digest',
    projectId: 'orchard',
    selection: DEFAULT_SELECTION,
    runAt: Date.now(),
    createdAt: 1,
  });

  assert.equal(hookBus.emitCortexEvent.mock.calls[0]?.[0], 'cortex:schedule.fired');
  assert.equal(calls.length, 1);
}));

test('scheduler get returns a task by id and null for missing ids', withTempSchedules(async ({ scheduler }) => {
  assert.equal((await scheduler.get('int1')).message, 'interval task');
  assert.equal(await scheduler.get('missing'), null);
}));

test('scheduler update of an interval refreshes nextRun', withTempSchedules(async ({ scheduler }) => {
  // ScheduleRepo.findTask returns a live reference into the JsonRepository cache;
  // updateTask then mutates that same object in-place, so capture primitives up front.
  const before = await scheduler.get('int1');
  const beforeNextRun = before.nextRun;
  const updated = await scheduler.update('int1', { intervalMs: 7200000 });

  assert.equal(updated.intervalMs, 7200000);
  assert.ok(updated.nextRun >= Date.now());
  assert.ok(updated.nextRun > beforeNextRun, `expected ${updated.nextRun} > ${beforeNextRun}`);
  assert.equal((await scheduler.get('int1')).intervalMs, 7200000);
}));

test('scheduler pause marks a recurring task paused and resume reactivates it', withTempSchedules(async ({ scheduler }) => {
  const paused = await scheduler.pause('int1');
  assert.equal(paused.isPaused, true);
  assert.ok(paused.pausedAt >= Date.now() - 1000);
  assert.equal(paused.pausedBy, 'user');
  assert.equal(paused.nextRun, null);
  assert.equal((await scheduler.get('int1')).isPaused, true);

  const resumed = await scheduler.resume('int1');
  assert.equal(resumed.isPaused, false);
  assert.equal(resumed.pausedAt, null);
  assert.equal(resumed.pausedBy, null);
  assert.ok(resumed.nextRun >= Date.now());
  assert.equal((await scheduler.get('int1')).isPaused, false);
}));

test('scheduler pause rejects once tasks', withTempSchedules(async ({ scheduler }) => {
  await scheduler.add(normalizeScheduleSpec({ type: 'once', delay: '1m', message: 'one shot', projectId: 'project-three' }));
  const onceTask = (await scheduler.list()).find(task => task.type === 'once');

  await assert.rejects(scheduler.pause(onceTask.id), /cannot pause once schedule/i);
}));

test('scheduler update rejects invalid fields for the task type', withTempSchedules(async ({ scheduler }) => {
  await assert.rejects(scheduler.update('daily1', { intervalMs: 5000 }), /invalid fields/i);
}));

// --- Hot-reload integration: external write → _hotReload() reads fresh state ---
// Regression: ISS-CS-005. scheduler._hotReload() must call repo.invalidate() before read();
// otherwise stale cache hides external removals and the daemon re-persists deleted entries.

test('scheduler _hotReload picks up external removal from schedules.json', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-hot-reload-'));
  const schedulesFile = path.join(tempDir, 'schedules.json');
  fs.writeFileSync(schedulesFile, JSON.stringify({
    tasks: [
      { id: 'keep', type: 'interval', intervalMs: 60_000, message: 'keep', projectId: 'project-one', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000 },
      { id: 'remove-me', type: 'interval', intervalMs: 60_000, message: 'removeme', projectId: 'project-one', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000 },
    ],
  }, null, 2));
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: false });
  try {
    await scheduler.start();
    assert.equal(scheduler.timers.size, 2);
    assert.ok(scheduler.timers.has('remove-me'));

    // External writer (e.g. `cortex schedule remove`) modifies the file directly, bypassing the repo.
    fs.writeFileSync(schedulesFile, JSON.stringify({
      tasks: [
        { id: 'keep', type: 'interval', intervalMs: 60_000, message: 'keep', projectId: 'project-one', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000 },
      ],
    }, null, 2));

    await scheduler._hotReload();

    assert.equal(scheduler.timers.size, 1, 'hot-reload must drop the removed timer');
    assert.ok(scheduler.timers.has('keep'));
    assert.ok(!scheduler.timers.has('remove-me'));

    // A subsequent mutate (e.g. lastRun update) must write only the kept task — not resurrect the removed one.
    await scheduler.update('keep', { message: 'keep-updated' });
    const persisted = JSON.parse(fs.readFileSync(schedulesFile, 'utf8'));
    const ids = persisted.tasks.map((t: { id: string }) => t.id).sort();
    assert.deepEqual(ids, ['keep'], 'removed entry must not be resurrected by stale cache');
  } finally {
    scheduler.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scheduler _hotReload picks up external additions from schedules.json', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-hot-reload-'));
  const schedulesFile = path.join(tempDir, 'schedules.json');
  fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [] }, null, 2));
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: false });
  try {
    await scheduler.start();
    assert.equal(scheduler.timers.size, 0);

    fs.writeFileSync(schedulesFile, JSON.stringify({
      tasks: [
        { id: 'new', type: 'interval', intervalMs: 60_000, message: 'new', projectId: 'project-one', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000 },
      ],
    }, null, 2));

    await scheduler._hotReload();

    assert.equal(scheduler.timers.size, 1);
    assert.ok(scheduler.timers.has('new'));
  } finally {
    scheduler.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scheduler _hotReload applies a pause and a resume written by another process', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-hot-reload-'));
  const schedulesFile = path.join(tempDir, 'schedules.json');
  const task = { id: 'ext', type: 'interval', intervalMs: 60_000, message: 'ext', projectId: 'p', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000 };
  fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [task] }));
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: false });
  try {
    await scheduler.start();
    assert.ok(scheduler.timers.has('ext'));

    fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [{ ...task, isPaused: true, pausedBy: 'user', nextRun: null }] }));
    await scheduler._hotReload();
    assert.ok(!scheduler.timers.has('ext'), 'an outside pause must stop the timer');

    fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [{ ...task, isPaused: false, nextRun: Date.now() + 60_000 }] }));
    await scheduler._hotReload();
    assert.ok(scheduler.timers.has('ext'), 'an outside resume must re-arm the timer');
  } finally {
    scheduler.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scheduler _hotReload after its own writes reports nothing, paused and fired-once tasks included', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-hot-reload-'));
  const schedulesFile = path.join(tempDir, 'schedules.json');
  fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [] }));
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: false });
  const notices: string[] = [];
  scheduler.setAdminNotifier((text) => notices.push(text));
  try {
    await scheduler.start();
    const recurring = await scheduler.add(normalizeScheduleSpec({ type: 'interval', interval: '1h', message: 'r', selection: DEFAULT_SELECTION }));
    await scheduler.pause(recurring.id);
    const once = await scheduler.add(normalizeScheduleSpec({ type: 'once', delay: '1h', message: 'o', selection: DEFAULT_SELECTION }));
    await scheduler.remove(once.id);

    await scheduler._hotReload();
    assert.deepEqual(notices, []);
  } finally {
    scheduler.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a failing fire does not end a recurring task: the next fire still happens', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-fire-error-'));
  const schedulesFile = path.join(tempDir, 'schedules.json');
  fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [{
    id: 'fast', type: 'interval', intervalMs: 50, message: 'tick', projectId: 'p', selection: DEFAULT_SELECTION, createdAt: 1, nextRun: 0,
  }] }));
  let runs = 0;
  const scheduler = new Scheduler(async () => { runs++; }, {}, { schedulesFile, watchFile: false });
  try {
    await scheduler.start();
    vi.spyOn(scheduler._repo, 'updateTask').mockRejectedValueOnce(new Error('disk unavailable'));

    const deadline = Date.now() + 3_000;
    while (runs < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));

    assert.ok(runs >= 2, `expected a second fire after the failed one, got ${runs} run(s)`);
    assert.ok(scheduler.timers.has('fast'), 'the task is still armed');
  } finally {
    scheduler.stop();
    await scheduler.drain();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('startup reports an overdue once task before dropping it', withTempSchedules(async ({ scheduler, schedulesFile }) => {
  const notices: string[] = [];
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  scheduler.setAdminNotifier((text: string) => notices.push(text));
  fs.writeFileSync(schedulesFile, JSON.stringify({ tasks: [{
    id: 'missed', type: 'once', runAt: now - 120_000, message: 'send digest',
    projectId: 'general', selection: DEFAULT_SELECTION, createdAt: now - 180_000,
  }] }));
  try {
    await scheduler.start();
    assert.deepEqual(await scheduler.list(), []);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /send digest/);
    assert.match(notices[0], /120/);
    await scheduler.start();
    assert.equal(notices.length, 1);
  } finally {
    vi.restoreAllMocks();
  }
}));
