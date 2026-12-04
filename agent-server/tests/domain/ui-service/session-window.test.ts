import { test } from 'vitest';
import assert from 'node:assert/strict';
import { selectSessionWindow, type WindowCandidate, type WindowRequest } from '../../../src/domain/ui-service/query/session-window.js';

/** `day` sets recency: a higher day is more recent. */
function s(sessionId: string, day: number, extra: Partial<WindowCandidate> = {}): WindowCandidate {
  const at = new Date(Date.UTC(2026, 0, 1 + day)).toISOString();
  return { sessionId, projectId: 'p', lastUsedAt: at, createdAt: at, unread: false, live: false, ...extra };
}

function request(extra: Partial<WindowRequest> = {}): WindowRequest {
  return { perProject: 2, fullProjects: new Set(), include: new Set(), ...extra };
}

function ids(direct: WindowCandidate[], req: WindowRequest = request()): string[] {
  return [...selectSessionWindow(direct, req).ids].sort();
}

test('each project sends its most recent rows up to the cap', () => {
  const direct = [s('a1', 1), s('a2', 2), s('a3', 3), s('b1', 1, { projectId: 'q' })];
  assert.deepEqual(ids(direct), ['a2', 'a3', 'b1']);
});

test('starred, unread, live and named sessions come whatever their age', () => {
  const direct = [
    s('new1', 9), s('new2', 8),
    s('star', 1, { starred: true }), s('unread', 1, { unread: true }), s('live', 1, { live: true }), s('named', 1), s('old', 1),
  ];
  // Cap 3: unread, new1, new2 (unread ranks first); the rest are pulled in by their own rule.
  const req = request({ perProject: 3, include: new Set(['named']) });
  assert.deepEqual(ids(direct, req), ['live', 'named', 'new1', 'new2', 'star', 'unread']);
});

test('unread rows take the cap first, as the rail orders them', () => {
  const direct = [s('new', 9), s('mid', 8), s('u1', 1, { unread: true }), s('u2', 2, { unread: true })];
  // u1/u2 fill the nested and the flat cap alike; `new` and `mid` are outside both.
  assert.deepEqual(ids(direct), ['u1', 'u2']);
});

test('a lead brings all its workers and a worker brings its lead', () => {
  const direct = [
    s('lead', 9), s('w1', 1, { teamLeadId: 'lead' }), s('w2', 1, { teamLeadId: 'lead' }),
    s('x', 8), s('y', 7),
    s('oldLead', 0), s('liveWorker', 0, { teamLeadId: 'oldLead', live: true }),
  ];
  assert.deepEqual(ids(direct), ['lead', 'liveWorker', 'oldLead', 'w1', 'w2', 'x']);
});

test('the cap counts nested workers as part of their lead and also covers the flat order', () => {
  // Nested: lead, a, b are the top rows → lead + a. Flat: w (newest), lead → w + lead.
  const direct = [s('w', 9, { teamLeadId: 'lead' }), s('lead', 8), s('a', 7), s('b', 6)];
  assert.deepEqual(ids(direct), ['a', 'lead', 'w']);
});

test('an expanded project is sent whole', () => {
  const direct = [s('a1', 1), s('a2', 2), s('a3', 3)];
  assert.deepEqual(ids(direct, request({ fullProjects: new Set(['p']) })), ['a1', 'a2', 'a3']);
});

test('counts cover the whole project, leaving out starred sessions and nested workers', () => {
  const direct = [
    s('lead', 5), s('w1', 4, { teamLeadId: 'lead' }), s('w2', 3, { teamLeadId: 'lead' }),
    s('a', 2), s('star', 1, { starred: true }), s('orphan', 1, { teamLeadId: 'gone' }),
  ];
  assert.deepEqual(selectSessionWindow(direct, request()).counts, { p: { own: 5, ownTop: 3 } });
});

test('a project the reader scrolled into sends its own depth', () => {
  const direct = [s('a1', 1), s('a2', 2), s('a3', 3), s('a4', 4), s('b1', 1, { projectId: 'q' }), s('b2', 2, { projectId: 'q' })];
  assert.deepEqual(ids(direct, request({ perProject: 1, depth: { p: 3 } })), ['a2', 'a3', 'a4', 'b2']);
});
