import { test } from 'vitest';
import assert from 'node:assert/strict';
import { handleMonitorsList } from '../../../src/domain/ui-service/query/monitors.js';
import { handleStopMonitor } from '../../../src/domain/ui-service/mutate/monitors.js';
import type { UiServiceDeps } from '../../../src/domain/ui-service/types.js';
import type { MonitorRecord } from '../../../src/store/monitor-repo.js';
import { makeUiDeps } from './ui-deps-fixture.js';

const T0 = Date.UTC(2026, 10, 20, 10, 0, 0);

function mon(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: 'mon_aaaa', label: 'train', command: 'tail -n0 -F log | grep --line-buffered ERROR',
    owner: { sessionId: 's1', channel: 'web:s1', project: null },
    device: null, cwd: '/work', createdAt: T0, expiresAt: T0 + 3600_000, maxWakes: 20,
    offset: 128, pending: ['secret line'], omitted: 0, pendingSince: T0,
    wakes: 2, lastWakeAt: T0 + 60_000, lastReadAt: T0, readFailingSince: null, end: null,
    ...overrides,
  };
}

function depsWith(records: MonitorRecord[], stop: (id: string) => Promise<boolean> = async () => true): UiServiceDeps {
  return makeUiDeps({
    sessionStore: {
      listByProject: async () => [], listByOrigin: async () => [], listResumable: async () => [],
      getById: async (id: string) => (id === 's1' ? ({ sessionId: 's1', channel: 'web:s1' } as any) : null),
    },
    monitorRegistry: { list: async () => records, stop },
  });
}

test('lists this session\'s monitors, soonest deadline first', async () => {
  const later = mon({ id: 'mon_later', expiresAt: T0 + 7200_000 });
  const soon = mon({ id: 'mon_soon', expiresAt: T0 + 60_000 });
  const rebound = mon({ id: 'mon_rebound', owner: { sessionId: 'old', channel: 'web:s1', project: null } });
  const theirs = mon({ id: 'mon_theirs', owner: { sessionId: 's2', channel: 'web:s2', project: null } });
  const out = await handleMonitorsList(depsWith([later, soon, rebound, theirs]), { sessionId: 's1' });
  assert.deepEqual(out.map((m) => m.id), ['mon_soon', 'mon_rebound', 'mon_later']);
});

test('the view carries status, never the cwd or undelivered output', async () => {
  const [view] = await handleMonitorsList(depsWith([mon({
    device: 'lab', readFailingSince: T0 + 5_000, end: { reason: 'exit', detail: 'the command exited with code 0' },
  })]), { sessionId: 's1' });
  assert.deepEqual(view, {
    id: 'mon_aaaa', label: 'train', command: 'tail -n0 -F log | grep --line-buffered ERROR', device: 'lab',
    createdAt: T0, expiresAt: T0 + 3600_000, wakes: 2, maxWakes: 20, lastWakeAt: T0 + 60_000,
    unreachableSince: T0 + 5_000, ending: true,
  });
  assert.equal(JSON.stringify(view).includes('secret line'), false);
});

test('without the monitor dep the list is empty and stop is a no-op', async () => {
  assert.deepEqual(await handleMonitorsList(makeUiDeps(), { sessionId: 's1' }), []);
  assert.deepEqual(await handleStopMonitor(makeUiDeps(), { monitorId: 'mon_aaaa' }), { ok: true, data: { stopped: false } });
});

test('stop passes through the registry result and reports failures', async () => {
  const stopped: string[] = [];
  const ok = await handleStopMonitor(depsWith([], async (id) => { stopped.push(id); return true; }), { monitorId: 'mon_aaaa' });
  assert.deepEqual(ok, { ok: true, data: { stopped: true } });
  assert.deepEqual(stopped, ['mon_aaaa']);
  const failed = await handleStopMonitor(depsWith([], async () => { throw new Error('disk'); }), { monitorId: 'mon_aaaa' });
  assert.equal(failed.ok, false);
});
