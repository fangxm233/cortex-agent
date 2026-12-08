import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STORE_DIR, WORKSPACE_DIR } from '../../../src/core/paths.js';
import { ConversationHistoryRepo, type HistoryEvent } from '../../../src/store/conversation-history-repo.js';
import type { Session } from '../../../src/store/session-registry-repo.js';
import {
  countTurns, digestTitle, digestTurns, formatDigestTime, loadDigestSource, renderDigest, renderDigestHeader,
} from '../../../src/domain/sessions/session-digest.js';

let dirSeq = 0;
function repo(): ConversationHistoryRepo {
  return new ConversationHistoryRepo(path.join(STORE_DIR, `digest-tests-${++dirSeq}`));
}

function session(sessionId: string, extra: Partial<Session> = {}): Session {
  return {
    sessionId, projectId: 'orchard', channel: `web:${sessionId}`, backend: 'claude', kind: 'local', origin: 'direct',
    createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt: '2026-12-02T11:30:00.000Z', label: 'Quota gate design',
    selection: { backend: 'claude', provider: null, model: 'opus', thinking: null, connection: null },
    ...extra,
  } as Session;
}

const NOW = new Date('2026-12-08T09:15:00.000Z');

async function digestOf(history: ConversationHistoryRepo, s: Session, opts: Parameters<typeof renderDigest>[1] = {}) {
  const source = await loadDigestSource(s, { history, running: false, now: NOW });
  return { source, text: [...renderDigest(source, opts)].join('') };
}

test('a turn keeps the user text, the agent text, one line of tool counts and sent files', async () => {
  const history = repo();
  const id = 'sess-basic';
  await history.appendUser(id, {
    text: 'Compare the two designs', ts: '2026-12-01T10:03:00.000Z',
    attachments: [{ name: 'a.png', path: 'workspace/attachments/sess-basic/a.png', size: 1, mimeType: 'image/png' } as any],
  });
  await history.appendThinking(id, { text: 'SECRET THOUGHT' });
  await history.appendTool(id, { toolName: 'Bash', toolInput: 'ls -la' });
  await history.appendTool(id, { toolName: 'Bash', toolInput: 'git log' });
  await history.appendTool(id, { toolName: 'mcp__cortex-core__send_file', toolInput: '/tmp/report.pdf' });
  await history.appendToolResult(id, { toolUseId: 'x', content: 'TOOL OUTPUT', isError: false });
  await history.appendAssistant(id, { text: 'Design B wins.' });
  await history.appendAssistant(id, {
    text: '', attachments: [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 3, mimeType: 'application/pdf' } as any],
  });
  await history.appendAssistant(id, { text: 'Rate limited, resuming soon', noticeLevel: 'warning' as any });

  const { text } = await digestOf(history, session(id));
  assert.match(text, /## Turn 1 · user · 2026-12-01 10:03 UTC\nCompare the two designs\nAttached: .*attachments\/sess-basic\/a\.png/);
  assert.ok(text.includes(path.join(WORKSPACE_DIR, 'attachments/sess-basic/a.png')), 'workspace alias resolved to a real path');
  assert.match(text, /## Turn 1 · assistant\nDesign B wins\.\n_tools: Bash×2, send_file_\n_files: \/tmp\/report\.pdf_/);
  for (const hidden of ['SECRET THOUGHT', 'TOOL OUTPUT', 'ls -la', 'Rate limited']) assert.ok(!text.includes(hidden), hidden);
});

test('subagent rows are left out; the main agent\'s rows around them stay', async () => {
  const history = repo();
  const id = 'sess-subagent';
  const child = { id: 'toolu_spawn', type: 'explore', description: 'look' };
  await history.appendUser(id, { text: 'investigate' });
  await history.appendTool(id, {
    toolName: 'Agent', toolInput: 'look', toolUseId: 'toolu_spawn', subagent: child,
    subagentSpawns: [{ id: 'toolu_spawn', type: 'explore', description: 'look', prompt: 'look around' } as any],
  });
  await history.appendAssistant(id, { text: 'CHILD SAYS HI', subagent: child });
  await history.appendTool(id, { toolName: 'Grep', toolInput: 'needle', subagent: child });
  await history.appendAssistant(id, { text: 'Main agent summary' });

  const { text } = await digestOf(history, session(id));
  assert.ok(!text.includes('CHILD SAYS HI'));
  assert.match(text, /_tools: Agent_/, 'the spawning call is the main agent\'s own; the child\'s Grep is not');
  assert.ok(text.includes('Main agent summary'));
});

test('a rewind and an edit show what the session holds now', async () => {
  const history = repo();
  const id = 'sess-rewind';
  await history.appendUser(id, { text: 'first ask' });
  await history.appendAssistant(id, { text: 'first answer' });
  await history.appendUser(id, { text: 'second ask (typo)' });
  await history.appendAssistant(id, { text: 'answer to typo' });
  await history.appendUser(id, { text: 'third ask' });
  await history.appendAssistant(id, { text: 'third answer' });
  const removed = await history.truncateFromTurn(id, 1);
  await history.appendEditMarker(id, { originalText: removed!.text, originalTs: removed!.ts });
  await history.appendUser(id, { text: 'second ask (fixed)' });
  await history.appendAssistant(id, { text: 'answer to fixed' });

  const { text, source } = await digestOf(history, session(id));
  assert.equal(source.meta.turns, 2);
  for (const gone of ['typo', 'third']) assert.ok(!text.includes(gone), gone);
  assert.match(text, /## Turn 2 · user · .*\nsecond ask \(fixed\)/);
  assert.ok(text.includes('answer to fixed'));
});

test('a system-authored turn names its origin; an answered question becomes a note', async () => {
  const history = repo();
  const id = 'sess-origin';
  await history.appendUser(id, { text: 'worker finished', systemOrigin: 'agent-result' });
  await history.appendInteractionCreated(id, { id: 'q1', kind: 'ask-user', payload: {}, text: 'Which split?' });
  await history.appendInteractionResolved(id, { id: 'q1', status: 'answered', resolvedVia: 'web', text: 'Answered: val' });
  const { text } = await digestOf(history, session(id));
  assert.match(text, /## Turn 1 · user \(system: agent-result\) ·/);
  assert.match(text, /> \[ask-user\] Answered: val/);
});

test('the header carries identity, engine, times, turn count, snapshot time and a live mark', () => {
  const header = renderDigestHeader({
    sessionId: 'abc', title: 'T', projectId: 'orchard', backend: 'claude', model: 'opus',
    createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt: '2026-12-02T11:30:00.000Z', turns: 1,
    running: true, snapshotAt: NOW.toISOString(),
  });
  assert.equal(header, '# T\nsession abc · project orchard · claude/opus · created 2026-12-01 10:00 UTC · '
    + 'last used 2026-12-02 11:30 UTC · 1 turn · snapshot 2026-12-08 09:15 UTC · still running\n');
  assert.equal(formatDigestTime('not a date'), 'not a date');
});

test('a label-less session is titled by its first message, on one line', () => {
  const events = [{ type: 'user', text: 'line one\nline two', ts: '', turnIndex: 0 }] as HistoryEvent[];
  assert.equal(digestTitle({ label: null }, events), 'line one line two');
  assert.equal(digestTitle({ label: '  ' }, []), 'Untitled session');
  assert.equal(countTurns(events), 1);
});

test('a range keeps only the turns asked for; --tools lists each call', async () => {
  const history = repo();
  const id = 'sess-range';
  for (let i = 1; i <= 5; i += 1) {
    await history.appendUser(id, { text: `ask ${i}` });
    await history.appendTool(id, { toolName: 'Read', toolInput: `/src/file-${i}.ts` });
    await history.appendAssistant(id, { text: `answer ${i}` });
  }
  const { source, text } = await digestOf(history, session(id), { range: { from: 2, to: 3 }, tools: true });
  assert.deepEqual([...digestTurns(source.events, { from: 4 })].map(t => t.number), [4, 5]);
  assert.ok(text.includes('ask 2') && text.includes('ask 3'));
  assert.ok(!text.includes('ask 1') && !text.includes('ask 4'));
  assert.match(text, /Tools:\n- Read: \/src\/file-2\.ts/);
  assert.match(text, /· 5 turns ·/, 'the header still counts every turn');
});

test('a very large history renders turn by turn without a raw jsonl read', async () => {
  const history = repo();
  const id = 'sess-huge';
  const big = 'x'.repeat(20_000);
  for (let i = 0; i < 60; i += 1) {
    await history.appendUser(id, { text: `ask ${i}` });
    await history.appendToolResult(id, { toolUseId: `t${i}`, content: big, isError: false });
    await history.appendAssistant(id, { text: `answer ${i} ${big.slice(0, 1000)}` });
  }
  const file = path.join(STORE_DIR, `digest-tests-${dirSeq}`, `${id}.jsonl`);
  assert.ok(fs.statSync(file).size > 1_200_000, 'tool results make the raw file large');
  const source = await loadDigestSource(session(id), { history, running: false, now: NOW });
  const chunks = [...renderDigest(source)];
  assert.equal(chunks.length, 61, 'one header plus one chunk per turn');
  assert.ok(chunks.join('').length < 100_000, 'tool results never reach the digest');
});
