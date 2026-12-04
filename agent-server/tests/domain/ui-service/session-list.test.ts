import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  handleSessionsGet, handleSessionsList, handleSessionsSearch, handleSessionsWindow,
} from '../../../src/domain/ui-service/query/session-list.js';
import { handlePerfSessionOpen } from '../../../src/domain/ui-service/mutate/perf.js';
import type { UiServiceDeps } from '../../../src/domain/ui-service/types.js';
import { makeUiDeps, type UiDepsOverrides } from './ui-deps-fixture.js';

function day(n: number): string {
  return new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
}

function rec(sessionId: string, n: number, extra: Record<string, unknown> = {}) {
  return {
    sessionId, projectId: 'p1', channel: `C-${sessionId}`, backend: 'claude', kind: 'local' as const,
    origin: 'direct' as const, createdAt: day(n), lastUsedAt: day(n), label: sessionId as string | null, ...extra,
  };
}

const sessions = [
  ...Array.from({ length: 12 }, (_, i) => rec(`d${i}`, 10 + i)),
  rec('old-running', 1),
  rec('board', 2, { boardId: 'b1' }),
  rec('lead', 3),
  rec('worker', 30, { teamLeadId: 'lead' }),
  rec('q1', 5, { projectId: 'p2', label: 'Quantum notes' }),
  rec('nolabel', 4, { projectId: 'p2', label: null }),
  rec('run1', 6, { origin: 'scheduled', kind: 'scheduled', scheduleId: 'sch' }),
  rec('thr', 7, { origin: 'thread', label: 'quantum thread' }),
];

function deps(overrides: UiDepsOverrides = {}): UiServiceDeps {
  const sorted = [...sessions].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  return makeUiDeps({
    projectStore: {
      list: () => [{ id: 'p1', name: 'p1', kind: 'user' as const, contextDir: '/p1' }, { id: 'p2', name: 'p2', kind: 'user' as const, contextDir: '/p2' }],
      get: () => undefined, exists: () => true,
      getDefault: () => ({ id: 'general', name: 'general', kind: 'general' as const, contextDir: '/g' }),
      createProject: () => ({ ok: false, code: 'invalid-name' as const, message: 'stub' }),
    },
    sessionStore: {
      listByProject: async (pid: string) => sorted.filter(s => s.projectId === pid),
      listByOrigin: async (origin: string, pid?: string) => sorted.filter(s => s.origin === origin && (!pid || s.projectId === pid)),
      getById: async (id: string) => sorted.find(s => s.sessionId === id) ?? null,
    } as any,
    runningExecutions: {
      getAll: () => [],
      sessionState: (id: string) => ({ running: id === 'old-running', backgroundRunning: false, numTurns: null, executionId: id === 'old-running' ? 'e1' : null }),
    } as any,
    conversationHistory: { getFirstUserText: async (id: string) => (id === 'nolabel' ? 'a quantum question' : null) } as any,
    ...overrides,
  });
}

test('sessions.window sends each project its first rows, the live ones and the team, plus every scheduled run', async () => {
  const window = await handleSessionsWindow(deps(), { perProject: 3 });
  const direct = window.direct.map(s => s.sessionId).sort();
  // p1 top by recency: worker (nested under lead, so the flat cap) + d11, d10, d9; lead comes with
  // its worker; old-running is live. p2 is small enough to come whole.
  assert.deepEqual(direct, ['d10', 'd11', 'd9', 'lead', 'nolabel', 'old-running', 'q1', 'worker']);
  assert.deepEqual(window.scheduled.map(s => s.sessionId), ['run1']);
  assert.deepEqual(window.counts.p1, { own: 16, ownTop: 15 });
  assert.equal(window.direct.find(s => s.sessionId === 'nolabel')?.label, 'a quantum question');
});

test('sessions.window sends expanded projects whole and the named sessions', async () => {
  const window = await handleSessionsWindow(deps(), { perProject: 1, fullProjects: ['p2'], include: ['d0'] });
  const direct = new Set(window.direct.map(s => s.sessionId));
  assert.ok(direct.has('d0'));
  assert.ok(direct.has('q1') && direct.has('nolabel'));
  assert.ok(!direct.has('d5'));
});

test('sessions.window answers for one project when asked, without scheduled runs', async () => {
  const page = await handleSessionsWindow(deps(), { perProject: 1, projectId: 'p1', depth: { p1: 5 } });
  assert.ok(page.direct.every(s => s.projectId === 'p1'));
  // p1 top by recency: worker, d11, d10, d9, d8 (flat) and d11..d7 nested; lead with its worker; live.
  assert.deepEqual(page.direct.map(s => s.sessionId).sort(), ['d10', 'd11', 'd7', 'd8', 'd9', 'lead', 'old-running', 'worker']);
  assert.deepEqual(page.scheduled, []);
  assert.deepEqual(Object.keys(page.counts), ['p1']);
});

test('sessions.get builds one row, null for an unknown id', async () => {
  const row = await handleSessionsGet(deps(), { sessionId: 'old-running' });
  assert.equal(row?.running, true);
  assert.equal(await handleSessionsGet(deps(), { sessionId: 'missing' }), null);
});

test('sessions.search matches titles, derived titles and id prefixes, most recent first', async () => {
  const hits = await handleSessionsSearch(deps(), { query: 'QUANTUM' });
  assert.deepEqual(hits.map(s => s.sessionId), ['thr', 'q1', 'nolabel']);
  const direct = await handleSessionsSearch(deps(), { query: 'quantum', origin: 'direct' });
  assert.deepEqual(direct.map(s => s.sessionId), ['q1', 'nolabel']);
  assert.deepEqual((await handleSessionsSearch(deps(), { query: 'old-r' })).map(s => s.sessionId), ['old-running']);
});

test('sessions.search brings the lead of a matching worker and honours the limit', async () => {
  const hits = await handleSessionsSearch(deps(), { query: 'worker' });
  assert.deepEqual(hits.map(s => s.sessionId), ['worker', 'lead']);
  assert.equal((await handleSessionsSearch(deps(), { query: 'd', limit: 2 })).length, 2);
});

test('sessions.list filters by board', async () => {
  const rows = await handleSessionsList(deps(), { boardId: 'b1' });
  assert.deepEqual(rows.map(s => s.sessionId), ['board']);
});

test('perf.sessionOpen acknowledges every report', async () => {
  const report = { sessionId: 'abcdef123456', totalMs: 3400, transcriptMs: 2900, cached: false, rows: 120 };
  assert.deepEqual(await handlePerfSessionOpen(deps(), report, { client: 'desktop' }), { ok: true, data: { ok: true } });
});
