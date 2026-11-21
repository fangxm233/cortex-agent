import { afterEach, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// fs.watch throws EMFILE while `active`, as it does once the user's inotify instances run out.
const emfile = vi.hoisted(() => ({
  active: false,
  wrap(actual: typeof import('node:fs')) {
    const watch = (...args: unknown[]) => {
      if (emfile.active) throw Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' });
      return (actual.watch as (...a: unknown[]) => fs.FSWatcher)(...args);
    };
    return { ...actual, default: { ...actual, watch }, watch };
  },
}));
vi.mock('node:fs', async (importOriginal) => emfile.wrap(await importOriginal()));
vi.mock('fs', async (importOriginal) => emfile.wrap(await importOriginal()));
vi.mock('@core/hook-bus.js', () => ({ emitCortexEvent: vi.fn().mockResolvedValue([]) }));

import { WATCH_FALLBACK_MS } from '../../src/core/resilient-watch.js';
import { ProjectStore } from '../../src/domain/projects/project-store.js';
import { Scheduler } from '../../src/domain/scheduling/scheduler.js';
import { startMemoryWatcher, stopMemoryWatcher } from '../../src/domain/memory/watcher.js';
import { DEFAULT_SELECTION, seedScheduleModels } from '../domain/scheduling/selection-fixture.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function useFakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

function writeSchedules(file: string, ids: string[]): void {
  const tasks = ids.map((id) => ({
    id, type: 'interval', intervalMs: 60_000, message: id, projectId: 'p',
    selection: DEFAULT_SELECTION, createdAt: 1, nextRun: Date.now() + 60_000,
  }));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ tasks }, null, 2));
  fs.renameSync(tmp, file);
}

beforeAll(() => seedScheduleModels());

afterEach(() => {
  emfile.active = false;
  stopMemoryWatcher();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('ProjectStore finds a new project directory by polling when fs.watch fails', async () => {
  useFakeTimers();
  emfile.active = true;
  const projectsDir = tempDir('project-store-poll-');
  const store = new ProjectStore({ projectsDir, watchEnabled: true });
  await store.initialize();
  try {
    fs.mkdirSync(path.join(projectsDir, 'later'));
    await vi.advanceTimersByTimeAsync(WATCH_FALLBACK_MS + 1_000);
    assert.ok(store.exists('later'));
  } finally {
    store.destroy();
  }
});

test('Scheduler hot-reloads schedules.json by polling when fs.watch fails', async () => {
  useFakeTimers();
  emfile.active = true;
  const schedulesFile = path.join(tempDir('scheduler-poll-'), 'schedules.json');
  writeSchedules(schedulesFile, []);
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: true });
  await scheduler.start();
  try {
    writeSchedules(schedulesFile, ['from-cli']);
    await vi.advanceTimersByTimeAsync(WATCH_FALLBACK_MS + 300);
    await vi.waitFor(() => assert.ok(scheduler.timers.has('from-cli')));
  } finally {
    scheduler.stop();
  }
});

test('Scheduler keeps hot-reloading across atomic replacements of schedules.json', async () => {
  const schedulesFile = path.join(tempDir('scheduler-watch-'), 'schedules.json');
  writeSchedules(schedulesFile, []);
  const scheduler = new Scheduler(async () => {}, {}, { schedulesFile, watchFile: true });
  await scheduler.start();
  try {
    writeSchedules(schedulesFile, ['first']);
    await vi.waitFor(() => assert.ok(scheduler.timers.has('first')), { timeout: 3_000 });
    writeSchedules(schedulesFile, ['first', 'second']);
    await vi.waitFor(() => assert.ok(scheduler.timers.has('second')), { timeout: 3_000 });
  } finally {
    scheduler.stop();
  }
});

test('memory watcher regenerates indexes by polling when fs.watch fails', async () => {
  useFakeTimers();
  emfile.active = true;
  const root = tempDir('memory-watcher-poll-');
  fs.mkdirSync(path.join(root, 'existing', 'experiments'), { recursive: true });
  const regens: string[] = [];
  startMemoryWatcher({ projectsDir: root, regen: (project) => regens.push(project), debounceMs: 50 });
  const settle = () => vi.advanceTimersByTimeAsync(WATCH_FALLBACK_MS + 100);

  fs.writeFileSync(path.join(root, 'existing', 'experiments', 'EXP-001.md'), '---\nid: EXP-001\n---\n');
  await settle();
  assert.deepEqual(regens.splice(0), ['existing']);

  fs.mkdirSync(path.join(root, 'fresh', 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(root, 'fresh', 'knowledge', 'K-001.md'), '---\nid: K-001\n---\n');
  await settle();
  assert.deepEqual(regens.splice(0), ['fresh']);

  fs.writeFileSync(path.join(root, 'existing', 'experiments', 'index.md'), '# generated\n');
  fs.writeFileSync(path.join(root, 'existing', 'experiments', 'notes.txt'), 'not memory\n');
  await settle();
  assert.deepEqual(regens, []);
});
