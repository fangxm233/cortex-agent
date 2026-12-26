import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionRegistryRepo, type Session } from '../../src/store/session-registry-repo.js';

let tmpDir = '';
let testId = 0;

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-session-registry-jsonl-'));
});

afterAll(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function nextPaths() {
  const id = testId++;
  return { filePath: path.join(tmpDir, `session-registry-${id}.jsonl`) };
}

function baseSession(id: string): Session {
  return {
    sessionId: id,
    projectId: 'proj',
    channel: 'C001',
    backend: 'claude',
    kind: 'local',
    origin: 'direct',
    createdAt: '2025-01-01T00:00:00.000Z',
    lastUsedAt: '2025-01-01T00:00:00.000Z',
    label: 'label',
    selection: null,
    backendSessionId: null,
    scheduleId: null,
  };
}

function registerOpts(id: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId: id,
    channel: 'C001',
    backend: 'claude',
    kind: 'local' as const,
    projectId: 'proj',
    label: 'label',
    ...extra,
  };
}

function jsonlLines(filePath: string) {
  const text = fssync.readFileSync(filePath, 'utf8');
  return text.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function lineText(value: unknown) {
  return `${JSON.stringify(value)}\n`;
}

async function fileText(filePath: string) {
  return fs.readFile(filePath, 'utf8');
}

test('session registry appends one JSONL event per mutation and keeps prior prefix bytes', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-a'));
  const prefix = await fileText(filePath);

  await Promise.all([
    repo.registerSession(registerOpts('sess-b')),
    repo.updateSession('sess-a', { label: 'updated label' }),
  ]);

  const text = await fileText(filePath);
  assert.ok(text.startsWith(prefix));
  const lines = jsonlLines(filePath);
  assert.equal(lines.length, 3);
  // B.T1: updateSession now emits a delta `patch`, not a whole-record `put`.
  assert.deepEqual(lines.map(line => line.op), ['put', 'put', 'patch']);
  assert.equal((await repo.getById('sess-a'))?.label, 'updated label');
});

test('session registry replays concurrent appends after restart without rewriting the journal', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  const ids = Array.from({ length: 10 }, (_, i) => `sess-${i}`);

  await Promise.all(ids.map(id => repo.registerSession(registerOpts(id))));
  await Promise.all(ids.slice(0, 5).map((id, i) => repo.updateSession(id, { label: `l-${i}` })));

  const reopened = new SessionRegistryRepo(filePath);
  const sessions = await reopened.listRecentSessions(20);
  assert.equal(sessions.length, 10);
  assert.deepEqual(new Set(sessions.map(session => session.sessionId)), new Set(ids));
  assert.equal((await reopened.getById('sess-0'))?.label, 'l-0');
  assert.equal(jsonlLines(filePath).length, 15);
});

test('session registry hides delete-intent sessions from normal queries and replays commit', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-live'));
  await repo.registerSession(registerOpts('sess-stale'));
  await repo.updateSession('sess-stale', { lastUsedAt: '2020-01-01T00:00:00.000Z' });

  const pending = await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), [], async () => ({
    claudeBackupPaths: ['/safe/sess-stale.jsonl.turn-1.bak'],
  }));
  assert.deepEqual(pending.map(entry => entry.session.sessionId), ['sess-stale']);
  assert.deepEqual(pending[0].cleanup.claudeBackupPaths, ['/safe/sess-stale.jsonl.turn-1.bak']);
  assert.equal(await repo.getById('sess-stale'), null);
  assert.equal(await repo.getById('sess-stale'), null);
  assert.deepEqual((await repo.listPendingDeletions()).map(entry => entry.session.sessionId), ['sess-stale']);

  assert.equal(await repo.commitDeletion('sess-stale'), true);
  assert.deepEqual(await repo.listPendingDeletions(), []);

  const reopened = new SessionRegistryRepo(filePath);
  assert.equal(await reopened.getById('sess-stale'), null);
  assert.equal((await reopened.getById('sess-live'))?.sessionId, 'sess-live');
  // B.T1: the stale-session lastUsedAt bump is now a `patch`, not a `put`.
  assert.deepEqual(jsonlLines(filePath).map(line => line.op), ['put', 'put', 'patch', 'delete-intent', 'delete-commit']);
});

test('session registry touchSessionUse bumps lastUsedAt and beginDeleteExpired share one admission mutex', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-touch'));
  await repo.updateSession('sess-touch', { lastUsedAt: '2020-01-01T00:00:00.000Z' });

  assert.equal(await repo.touchSessionUse('sess-touch'), true);
  assert.deepEqual(await repo.beginDeleteExpired(Date.now() - 1_000, []), []);

  await repo.updateSession('sess-touch', { lastUsedAt: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual((await repo.beginDeleteExpired(new Date(), [])).map(entry => entry.session.sessionId), ['sess-touch']);
  assert.equal(await repo.touchSessionUse('sess-touch'), false);
  assert.equal(await repo.commitDeletion('sess-touch'), true);
});

test('session registry pending delete-intent sessions cannot be revived by put-like updates or touch', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-pending'));
  await repo.updateSession('sess-pending', { lastUsedAt: '2020-01-01T00:00:00.000Z' });
  await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);

  await repo.updateSession('sess-pending', { label: 'revive-attempt', lastUsedAt: '2030-01-01T00:00:00.000Z' });
  await assert.rejects(() => repo.registerSession(registerOpts('sess-pending')), /pending-deletion/i);
  assert.equal(await repo.touchSessionUse('sess-pending'), false);
  assert.equal(await repo.getById('sess-pending'), null);
  assert.deepEqual((await repo.listPendingDeletions()).map(entry => entry.session.sessionId), ['sess-pending']);

  const reopened = new SessionRegistryRepo(filePath);
  assert.equal(await reopened.getById('sess-pending'), null);
  assert.deepEqual((await reopened.listPendingDeletions()).map(entry => entry.session.sessionId), ['sess-pending']);
});

test('legacy delete intents replay with an empty cleanup manifest', async () => {
  const { filePath } = nextPaths();
  const record = { ...baseSession('sess-legacy-intent'), name: 'cortex-legacy-intent' }; // legacy fixture
  await fs.writeFile(filePath, [
    JSON.stringify({ v: 1, op: 'put', id: record.sessionId, record }),
    JSON.stringify({ v: 1, op: 'delete-intent', id: record.sessionId, record }),
    '',
  ].join('\n'));

  const repo = new SessionRegistryRepo(filePath);
  const pending = await repo.listPendingDeletions();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].session.sessionId, record.sessionId);
  assert.equal(Object.hasOwn(pending[0].session, 'name'), false);
  assert.deepEqual(pending[0].cleanup, { claudeBackupPaths: [] });
});

test('session registry rolls back a partial append before later writes continue', async () => {
  const { filePath } = nextPaths();
  let fail = false;
  const repo = new SessionRegistryRepo(filePath, {
    writeAppend: async (handle, line) => {
      if (!fail) return handle.writeFile(line, 'utf8');
      await handle.write(line.slice(0, Math.max(1, Math.floor(line.length / 2))), 0, 'utf8');
      throw new Error('forced partial append');
    },
  });

  await repo.registerSession(registerOpts('sess-a'));
  const before = await fileText(filePath);
  fail = true;
  await assert.rejects(repo.registerSession(registerOpts('sess-b')), /forced partial append/);
  assert.equal(await fileText(filePath), before);

  fail = false;
  await repo.registerSession(registerOpts('sess-b'));
  const reopened = new SessionRegistryRepo(filePath);
  assert.equal((await reopened.getById('sess-a'))?.sessionId, 'sess-a');
  assert.equal((await reopened.getById('sess-b'))?.sessionId, 'sess-b');
});

test('session registry truncates an unterminated tail line during replay', async () => {
  const { filePath } = nextPaths();
  const first = lineText({ v: 1, op: 'put', id: 'sess-a', record: baseSession('sess-a') });
  const tail = JSON.stringify({ v: 1, op: 'put', id: 'sess-b', record: baseSession('sess-b') }).slice(0, 20);
  await fs.writeFile(filePath, `${first}${tail}`);

  const repo = new SessionRegistryRepo(filePath);
  const sessions = await repo.listRecentSessions(10);
  assert.deepEqual(sessions.map(session => session.sessionId), ['sess-a']);
  assert.equal(await fileText(filePath), first);
});

test('session registry fails closed on a malformed newline-terminated record', async () => {
  const { filePath } = nextPaths();
  const first = lineText({ v: 1, op: 'put', id: 'sess-a', record: baseSession('sess-a') });
  await fs.writeFile(filePath, `${first}{bad json}\n`);

  const repo = new SessionRegistryRepo(filePath);
  await assert.rejects(repo.listRecentSessions(10), /malformed/i);
  await assert.rejects(repo.registerSession(registerOpts('sess-b')), /malformed/i);
  assert.equal(await fileText(filePath), `${first}{bad json}\n`);
});

test('session registry preserves invalid lastUsedAt values instead of normalizing them away', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-invalid'));
  await repo.updateSession('sess-invalid', { lastUsedAt: 'not-a-date' });

  const reopened = new SessionRegistryRepo(filePath);
  assert.equal((await reopened.getById('sess-invalid'))?.lastUsedAt, 'not-a-date');
});

test('legacy duplicate names do not block distinct session ids during replay', async () => {
  const { filePath } = nextPaths();
  await fs.writeFile(filePath, [
    lineText({ v: 1, op: 'put', id: 'sess-a', record: { ...baseSession('sess-a'), name: 'cortex-dup' } }),
    lineText({ v: 1, op: 'put', id: 'sess-b', record: { ...baseSession('sess-b'), name: 'cortex-dup' } }),
  ].join(''));

  const repo = new SessionRegistryRepo(filePath);
  assert.deepEqual(new Set((await repo.listRecentSessions(10)).map(s => s.sessionId)), new Set(['sess-a', 'sess-b']));
});

test('session registry flush waits for an in-flight synced append', async () => {
  const { filePath } = nextPaths();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const repo = new SessionRegistryRepo(filePath, {
    writeAppend: async (handle, line) => {
      await gate;
      await handle.writeFile(line, 'utf8');
    },
  });

  const pending = repo.registerSession(registerOpts('sess-a'));
  let flushed = false;
  const flush = repo.flush().then(() => { flushed = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(flushed, false);

  release();
  await Promise.all([pending, flush]);
  assert.equal(flushed, true);
});

test('session registry compacts to live puts plus pending delete-intents and survives concurrent writes', async () => {
  const { filePath } = nextPaths();
  let compactCount = 0;
  const repo = new SessionRegistryRepo(filePath, {
    shouldCompact: ({ eventCount }) => eventCount > 4,
    onCompact: () => { compactCount += 1; },
  });

  await Promise.all([
    repo.registerSession(registerOpts('sess-a')),
    repo.registerSession(registerOpts('sess-b')),
    repo.registerSession(registerOpts('sess-c')),
  ]);
  await repo.updateSession('sess-a', { label: 'A1' });
  await repo.updateSession('sess-a', { label: 'A2' });
  await repo.updateSession('sess-b', { lastUsedAt: '2020-01-01T00:00:00.000Z' });
  await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);
  await repo.compactNow();

  assert.ok(compactCount >= 1);
  const lines = jsonlLines(filePath);
  assert.deepEqual(lines.map(line => `${line.op}:${line.id}`).sort(), [
    'delete-intent:sess-b',
    'put:sess-a',
    'put:sess-c',
  ]);

  const reopened = new SessionRegistryRepo(filePath);
  assert.equal((await reopened.getById('sess-a'))?.label, 'A2');
  assert.equal(await reopened.getById('sess-b'), null);
  assert.deepEqual((await reopened.listPendingDeletions()).map(entry => entry.session.sessionId), ['sess-b']);
});

test('registerSession defaults origin from kind, not from a bracketed label', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-bracket', { label: '[fix:login]' }));
  await repo.registerSession(registerOpts('sess-sched', { kind: 'scheduled', label: '[a:b]' }));

  assert.equal((await repo.getById('sess-bracket'))?.origin, 'direct');
  assert.equal((await repo.getById('sess-sched'))?.origin, 'scheduled');
  assert.deepEqual((await repo.listByOrigin('direct')).map(s => s.sessionId), ['sess-bracket']);
});

test('session registry preserves explicit origin and markRead after invalidate', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-origin', {
    origin: 'thread',
    label: '[thr_1:coder]',
    scheduleId: 'sched-1',
  }));

  await repo.markRead('sess-origin');
  repo.invalidate();
  const record = await repo.getById('sess-origin');
  assert.equal(record?.origin, 'thread');
  assert.equal(record?.scheduleId, 'sched-1');
  assert.ok(record?.lastReadAt);
});

test('session registry replays a board binding set at registration and rebinding', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-board', { boardId: 'b-1' }));
  assert.equal((await new SessionRegistryRepo(filePath).getById('sess-board'))?.boardId, 'b-1');

  await repo.bindBoard('sess-board', 'b-2');
  assert.equal((await new SessionRegistryRepo(filePath).getById('sess-board'))?.boardId, 'b-2');
});

test('session registry replays clean mode and its workspace; ordinary sessions carry neither', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-clean', { clean: true, workspaceDir: '/srv/workspaces/a1b2c3d4' }));
  await repo.registerSession(registerOpts('sess-plain'));
  const plain = jsonlLines(filePath).find(line => line.record?.sessionId === 'sess-plain')?.record;
  assert.equal('clean' in plain, false);
  assert.equal('workspaceDir' in plain, false);

  await repo.batch(ops => ops.updateById('sess-plain', record => ({ ...record, clean: true, workspaceDir: '/srv/workspaces/e5f6' })));
  const reopened = new SessionRegistryRepo(filePath);
  const clean = await reopened.getById('sess-clean');
  assert.equal(clean?.clean, true);
  assert.equal(clean?.workspaceDir, '/srv/workspaces/a1b2c3d4');
  assert.equal((await reopened.getById('sess-plain'))?.workspaceDir, '/srv/workspaces/e5f6');
});

test('session registry replays worker fields and lists a lead\'s workers', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('sess-lead'));
  await repo.registerSession(registerOpts('sess-w1', {
    teamLeadId: 'sess-lead', workerName: 'scout', workerBrief: 'Map the grasp dataset',
  }));
  await repo.registerSession(registerOpts('sess-w2', { teamLeadId: 'sess-lead', workerName: 'builder' }));
  await repo.registerSession(registerOpts('sess-other', { teamLeadId: 'sess-elsewhere', workerName: 'scout' }));

  // Ordinary sessions carry no worker fields at all.
  const lead = await repo.getById('sess-lead');
  assert.equal(lead?.teamLeadId ?? null, null);
  assert.equal(lead?.workerName ?? null, null);
  assert.equal(lead?.workerBrief ?? null, null);

  const reopened = new SessionRegistryRepo(filePath);
  const w1 = await reopened.getById('sess-w1');
  assert.equal(w1?.teamLeadId, 'sess-lead');
  assert.equal(w1?.workerName, 'scout');
  assert.equal(w1?.workerBrief, 'Map the grasp dataset');
  assert.equal((await reopened.getById('sess-w2'))?.workerName, 'builder');
  assert.deepEqual((await reopened.listWorkers('sess-lead')).map(s => s.sessionId).sort(), ['sess-w1', 'sess-w2']);
  assert.deepEqual(await reopened.listWorkers('sess-w1'), []);
});

test('retention keeps a stale worker while its lead lives and deletes fresh workers with their lead', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  const stale = '2020-01-01T00:00:00.000Z';
  await repo.registerSession(registerOpts('sess-lead'));
  await repo.registerSession({ ...registerOpts('sess-w1'), teamLeadId: 'sess-lead', workerName: 'w1' });
  await repo.registerSession(registerOpts('sess-lead2'));
  await repo.registerSession({ ...registerOpts('sess-w2'), teamLeadId: 'sess-lead2', workerName: 'w2' });
  await repo.registerSession({ ...registerOpts('sess-orphan'), teamLeadId: 'sess-gone', workerName: 'o' });
  await repo.updateSession('sess-w1', { lastUsedAt: stale });
  await repo.updateSession('sess-lead2', { lastUsedAt: stale });
  await repo.updateSession('sess-orphan', { lastUsedAt: stale });

  const pending = await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);
  assert.deepEqual(
    pending.map(entry => entry.session.sessionId).sort(),
    ['sess-lead2', 'sess-orphan', 'sess-w2'],
    'w1 waits for its live lead; w2 (fresh) goes with its expired lead; an orphan ages out normally',
  );
  assert.equal((await repo.getById('sess-w1'))?.workerName, 'w1');

  const protectedLead = new SessionRegistryRepo(nextPaths().filePath);
  await protectedLead.registerSession(registerOpts('l'));
  await protectedLead.registerSession({ ...registerOpts('w'), teamLeadId: 'l', workerName: 'w' });
  await protectedLead.updateSession('l', { lastUsedAt: stale });
  await protectedLead.updateSession('w', { lastUsedAt: stale });
  assert.deepEqual(await protectedLead.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), ['l']), [],
    'an in-use lead keeps its workers');
});

test('retention keeps starred and board sessions however old; an unstarred worker follows its lead', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  const stale = '2020-01-01T00:00:00.000Z';
  await repo.registerSession(registerOpts('sess-starred'));
  await repo.setStarred('sess-starred', true);
  await repo.registerSession(registerOpts('sess-board', { boardId: 'b-1' }));
  await repo.registerSession(registerOpts('sess-plain'));
  // A kept lead keeps its workers.
  await repo.registerSession(registerOpts('sess-lead'));
  await repo.setStarred('sess-lead', true);
  await repo.registerSession({ ...registerOpts('sess-worker'), teamLeadId: 'sess-lead', workerName: 'w' });
  // An expired lead takes its unstarred worker with it; a starred worker stays.
  await repo.registerSession(registerOpts('sess-lead2'));
  await repo.registerSession({ ...registerOpts('sess-worker2'), teamLeadId: 'sess-lead2', workerName: 'w2' });
  await repo.registerSession({ ...registerOpts('sess-worker3'), teamLeadId: 'sess-lead2', workerName: 'w3' });
  await repo.setStarred('sess-worker3', true);
  const ids = [
    'sess-starred', 'sess-board', 'sess-plain', 'sess-lead', 'sess-worker',
    'sess-lead2', 'sess-worker2', 'sess-worker3',
  ];
  for (const id of ids) await repo.updateSession(id, { lastUsedAt: stale });

  const pending = await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);
  assert.deepEqual(
    pending.map(entry => entry.session.sessionId).sort(),
    ['sess-lead2', 'sess-plain', 'sess-worker2'],
  );

  // Once its lead is gone, the starred worker is still kept by its own star.
  await repo.commitDeletions(pending.map(entry => entry.session.sessionId));
  assert.deepEqual(await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []), []);
});

/** A registry whose appends and compactions are counted; `compactAlways` forces a compaction
 *  check to pass after every append. */
function countingRepo(filePath: string, opts: { compactAlways?: boolean } = {}) {
  const counts = { appends: 0, compactions: 0 };
  const repo = new SessionRegistryRepo(filePath, {
    writeAppend: async (handle, text) => {
      counts.appends += 1;
      await handle.writeFile(text, 'utf8');
    },
    ...(opts.compactAlways ? { shouldCompact: () => true } : {}),
    onCompact: () => { counts.compactions += 1; },
  });
  return { repo, counts };
}

async function seedExpired(filePath: string, count: number, turnsPerSession = 0): Promise<string[]> {
  const lines: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `sess-${i}`;
    const channel = `web:${id}`;
    ids.push(id);
    lines.push(lineText({ v: 1, op: 'put', id, record: { ...baseSession(id), channel, lastUsedAt: '2020-01-01T00:00:00.000Z' } }));
    lines.push(lineText({ v: 1, op: 'bind', channel, sessionId: id }));
    lines.push(lineText({ v: 1, op: 'conversation', channel, kind: 'set', fields: { sessionId: id, backend: 'claude', profileName: null, updatedAt: '2020-01-01T00:00:00.000Z' } }));
    for (let t = 0; t < turnsPerSession; t += 1) {
      lines.push(lineText({ v: 1, op: 'turn', channel, kind: 'begin', turn: {
        turnIndex: t, userMessageTs: `M${t}`, userMessageText: 'hi', statusMessageTs: null, responseMessageTimestamps: [],
        executionId: null, backupPath: null, status: 'completed', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z',
      } }));
    }
  }
  await fs.writeFile(filePath, lines.join(''));
  return ids;
}

test('beginDeleteExpired, the channel release and commitDeletions each land as one append and one compaction check', async () => {
  const { filePath } = nextPaths();
  const ids = await seedExpired(filePath, 50, 2);
  const { repo, counts } = countingRepo(filePath, { compactAlways: true });

  const pending = await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);
  assert.equal(pending.length, 50);
  assert.deepEqual(counts, { appends: 1, compactions: 1 });

  assert.equal(await repo.releaseChannels(ids), 50);
  assert.deepEqual(counts, { appends: 2, compactions: 2 }, 'bindings, headers and turns in one append');
  assert.equal(await repo.getBoundSessionId('web:sess-0'), null);
  assert.deepEqual(await repo.getTurns('web:sess-0'), []);
  assert.equal(await repo.getConversationHeader('web:sess-0'), null);

  const committed = await repo.commitDeletions([...ids, 'not-pending', ids[0]]);
  assert.deepEqual(committed, ids);
  assert.deepEqual(counts, { appends: 3, compactions: 3 });
  assert.deepEqual(await repo.listPendingDeletions(), []);
  assert.deepEqual(await repo.commitDeletions(ids), [], 'a second commit is a no-op');
  assert.equal(counts.appends, 3, 'and appends nothing');

  const reopened = new SessionRegistryRepo(filePath);
  assert.deepEqual(await reopened.listRecentSessions(100), []);
  assert.deepEqual(await reopened.listPendingDeletions(), []);
});

test('a torn batch of delete commits replays its whole lines and leaves the rest pending', async () => {
  const { filePath } = nextPaths();
  const ids = await seedExpired(filePath, 5);
  const repo = new SessionRegistryRepo(filePath, { shouldCompact: () => false });
  await repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), []);

  // A crash in the middle of one batched write: two whole commit lines, then a torn third.
  const torn = [0, 1, 2].map(i => lineText({ v: 1, op: 'delete-commit', id: ids[i] })).join('');
  await fs.appendFile(filePath, torn.slice(0, torn.length - 10));

  const reopened = new SessionRegistryRepo(filePath);
  assert.deepEqual(
    (await reopened.listPendingDeletions()).map(entry => entry.session.sessionId).sort(),
    ids.slice(2).sort(),
  );
  assert.deepEqual((await reopened.commitDeletions(ids)).sort(), ids.slice(2).sort());
  assert.deepEqual(await new SessionRegistryRepo(filePath).listPendingDeletions(), []);
});

test('session registry does not compact on every append once its compacted state exceeds the base threshold', async () => {
  const { filePath } = nextPaths();
  // 20 live sessions with 40 turns each: the compacted journal has ~860 events, well above both
  // 512 and four events per live session.
  await seedExpired(filePath, 20, 40);
  const { repo, counts } = countingRepo(filePath);
  await repo.compactNow();
  counts.compactions = 0;

  for (let i = 0; i < 100; i += 1) await repo.markRead(`sess-${i % 20}`);
  assert.equal(counts.appends, 100);
  assert.equal(counts.compactions, 0);
});

test('a turn anchor survives a journal reload, and a malformed one is dropped', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  const anchor = { file: '/sessions/backend-a.jsonl', before: 'u-3' };
  await repo.batch(async (ops) => {
    await ops.setConversation('web:anc', { sessionId: 'anc', backend: 'claude', selection: null, updatedAt: 'T' });
    await ops.beginTurn('web:anc', {
      turnIndex: 0, userMessageTs: 'm0', userMessageText: 'x', statusMessageTs: null,
      responseMessageTimestamps: [], executionId: null, backupPath: null, anchor,
      status: 'processing', createdAt: 'T', updatedAt: 'T',
    });
    await ops.patchTurn('web:anc', 0, { anchor: { file: '/f' } as never });
  });
  const reopened = new SessionRegistryRepo(filePath);
  const turns = (await reopened.readConversation('web:anc'))!.turns;
  assert.equal(turns[0].anchor, undefined, 'the malformed patch replaced it');

  await reopened.batch(async (ops) => { await ops.patchTurn('web:anc', 0, { anchor }); });
  const again = new SessionRegistryRepo(filePath);
  assert.deepEqual((await again.readConversation('web:anc'))!.turns[0].anchor, anchor);
});

test('beginDelete takes the named sessions, starred or board-bound, with every worker of a named lead', async () => {
  const { filePath } = nextPaths();
  const repo = new SessionRegistryRepo(filePath);
  await repo.registerSession(registerOpts('lead'));
  await repo.registerSession({ ...registerOpts('w1'), teamLeadId: 'lead', workerName: 'w1' });
  await repo.registerSession({ ...registerOpts('w2'), teamLeadId: 'lead', workerName: 'w2' });
  await repo.setStarred('w2', true);
  await repo.registerSession(registerOpts('board', { boardId: 'b-1' }));
  await repo.registerSession(registerOpts('kept'));

  const pending = await repo.beginDelete(['lead', 'board', 'board', 'missing'], async (session) => ({
    claudeBackupPaths: [`${session.sessionId}.bak`],
  }));
  assert.deepEqual(pending.map(entry => entry.session.sessionId).sort(), ['board', 'lead', 'w1', 'w2']);
  assert.deepEqual(pending.find(entry => entry.session.sessionId === 'w1')?.cleanup, { claudeBackupPaths: ['w1.bak'] });
  assert.deepEqual((await repo.listRecentSessions(10)).map(s => s.sessionId), ['kept']);
  assert.deepEqual(await repo.beginDelete(['lead']), [], 'a pending session is not taken twice');

  const reopened = new SessionRegistryRepo(filePath);
  assert.deepEqual((await reopened.listPendingDeletions()).map(entry => entry.session.sessionId).sort(), ['board', 'lead', 'w1', 'w2']);
});

test('beginDelete of a worker alone leaves its lead and siblings', async () => {
  const repo = new SessionRegistryRepo(nextPaths().filePath);
  await repo.registerSession(registerOpts('lead'));
  await repo.registerSession({ ...registerOpts('w1'), teamLeadId: 'lead', workerName: 'w1' });
  await repo.registerSession({ ...registerOpts('w2'), teamLeadId: 'lead', workerName: 'w2' });
  assert.deepEqual((await repo.beginDelete(['w1'])).map(entry => entry.session.sessionId), ['w1']);
  assert.deepEqual((await repo.listWorkers('lead')).map(s => s.sessionId), ['w2']);
});

// --- Reads and writes that do not queue behind each other ---

/** A registry whose appends stop at a gate until the test opens it. */
function gatedRepo(filePath: string) {
  const appends: string[][] = [];
  let open: () => void = () => {};
  let gate: Promise<void> | null = null;
  let fail = false;
  const repo = new SessionRegistryRepo(filePath, {
    writeAppend: async (handle, text) => {
      appends.push(text.trimEnd().split('\n').map(line => `${JSON.parse(line).op}:${JSON.parse(line).id ?? JSON.parse(line).channel}`));
      if (gate) await gate;
      if (fail) throw new Error('disk full');
      await handle.writeFile(text, 'utf8');
    },
  });
  return {
    repo,
    appends,
    close: () => { gate = new Promise(resolve => { open = resolve; }); },
    open: () => { gate = null; open(); },
    failNext: () => { fail = true; },
    recover: () => { fail = false; },
  };
}

/** What `promise` has settled to after 20 ms, or 'waiting'. */
function soon<T>(promise: Promise<T>): Promise<T | 'waiting'> {
  return Promise.race([promise, new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), 20))]);
}

test('a read never waits for another session\'s write, and always sees its own', async () => {
  const { filePath } = nextPaths();
  await seedExpired(filePath, 3, 1);
  const g = gatedRepo(filePath);
  await g.repo.getById('sess-0');

  g.close();
  const rename = g.repo.rename('sess-0', 'renamed');
  const turn = g.repo.patchTurn('web:sess-0', 0, { executionId: 'exec-1' });

  const other = await soon(g.repo.getById('sess-1'));
  assert.equal(other === 'waiting' ? other : other?.sessionId, 'sess-1');
  assert.equal(await soon(g.repo.getBoundSessionId('web:sess-2')), 'sess-2');

  const own = g.repo.getById('sess-0');
  const listed = g.repo.listRecentSessions(10);
  const ownTurns = g.repo.getTurns('web:sess-0');
  assert.equal(await soon(own), 'waiting', 'a write requested first is seen, awaited or not');
  g.open();
  assert.equal((await own)?.label, 'renamed');
  assert.equal((await listed).find(s => s.sessionId === 'sess-0')?.label, 'renamed', 'a listing covers every session');
  assert.equal((await ownTurns)[0].executionId, 'exec-1');
  await Promise.all([rename, turn]);
});

test('writes queued during an fsync share the next append; a refused one takes nothing with it', async () => {
  const { filePath } = nextPaths();
  await seedExpired(filePath, 4);
  const g = gatedRepo(filePath);
  await g.repo.getById('sess-0');

  g.close();
  const first = g.repo.setStarred('sess-0', true);
  await soon(first);
  const queued = [
    g.repo.markRead('sess-1'),
    g.repo.batch(async (ops) => {
      await ops.bindChannel('web:new', 'sess-2');
      throw new Error('changed my mind');
    }),
    g.repo.markRead('sess-2'),
    g.repo.rename('sess-1', 'twice in one append'),
  ];
  const settled = Promise.allSettled(queued);
  g.open();
  assert.deepEqual((await settled).map(s => s.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  assert.deepEqual(g.appends, [['patch:sess-0'], ['patch:sess-1', 'patch:sess-2', 'patch:sess-1']]);

  const reopened = new SessionRegistryRepo(filePath);
  for (const repo of [g.repo, reopened]) {
    assert.equal((await repo.getById('sess-1'))?.label, 'twice in one append');
    assert.ok((await repo.getById('sess-2'))?.lastReadAt);
    assert.equal(await repo.getBoundSessionId('web:new'), null, 'the failed batch left no trace');
  }
});

test('a failed append rejects everything it carried, and later writes start from what is on disk', async () => {
  const { filePath } = nextPaths();
  await seedExpired(filePath, 2);
  const g = gatedRepo(filePath);
  await g.repo.getById('sess-0');
  const before = await fileText(filePath);

  g.failNext();
  const settled = await Promise.allSettled([g.repo.rename('sess-0', 'lost'), g.repo.bindChannel('web:x', 'sess-1')]);
  assert.deepEqual(settled.map(s => s.status), ['rejected', 'rejected']);
  assert.equal(await fileText(filePath), before);
  assert.equal((await g.repo.getById('sess-0'))?.label, 'label');

  g.recover();
  await g.repo.bindChannel('web:x', 'sess-1');
  assert.equal(await new SessionRegistryRepo(filePath).getBoundSessionId('web:x'), 'sess-1', 'not skipped as already bound');
});

test('a batch lands as one append and reaches readers whole', async () => {
  const { filePath } = nextPaths();
  await seedExpired(filePath, 1, 2);
  const g = gatedRepo(filePath);
  await g.repo.getById('sess-0');

  g.close();
  const batch = g.repo.batch(async (ops) => {
    await ops.setConversation('web:sess-0', { sessionId: 'sess-9' });
    await ops.clearTurns('web:sess-0');
    assert.deepEqual(ops.getTurns('web:sess-0'), [], 'the batch sees its own writes');
  }, 'web:sess-0');
  const reading = g.repo.readConversation('web:sess-0');
  assert.equal(await soon(reading), 'waiting');
  g.open();
  await batch;
  assert.deepEqual(await reading, { header: (await g.repo.getConversationHeader('web:sess-0')), turns: [] });
  assert.equal((await reading)?.header.sessionId, 'sess-9');
  assert.deepEqual(g.appends, [['conversation:web:sess-0', 'turn:web:sess-0']]);
});

test('preparing a deletion holds nobody up, and a session used meanwhile stays', async () => {
  const { filePath } = nextPaths();
  await seedExpired(filePath, 2, 1);
  const repo = new SessionRegistryRepo(filePath);
  let release!: () => void;
  const slowDisk = new Promise<void>(resolve => { release = resolve; });
  const cleanupOf = async (id: string) => { await slowDisk; return { claudeBackupPaths: [`/b/${id}`] }; };

  const sweep = repo.beginDeleteExpired(new Date('2021-01-01T00:00:00.000Z'), [], s => cleanupOf(s.sessionId));
  assert.equal(await soon(repo.touchSessionUse('sess-0')), true, 'a turn opens while the sweep looks at the disk');
  release();
  assert.deepEqual((await sweep).map(e => [e.session.sessionId, e.cleanup.claudeBackupPaths]), [['sess-1', ['/b/sess-1']]]);
  assert.equal((await repo.getById('sess-0'))?.sessionId, 'sess-0');

  // An explicit delete takes the session anyway, with a cleanup that matches how it looks now.
  let calls = 0;
  const removed = await repo.beginDelete(['sess-0'], async (_session, turns) => {
    calls += 1;
    if (calls === 1) await repo.patchTurn('web:sess-0', 0, { backupPath: '/b/late' });
    return { claudeBackupPaths: turns.flatMap(t => t.backupPath ?? []) };
  });
  assert.deepEqual(removed.map(e => e.cleanup.claudeBackupPaths), [['/b/late']]);
});
