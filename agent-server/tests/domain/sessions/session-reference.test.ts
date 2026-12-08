import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STORE_DIR, WORKSPACE_DIR } from '../../../src/core/paths.js';
import { createWorkspace } from '../../../src/core/workspace.js';
import { ConversationHistoryRepo } from '../../../src/store/conversation-history-repo.js';
import type { Session } from '../../../src/store/session-registry-repo.js';
import {
  clipMiddle, expandSessionRefs, INLINE_DIGEST_CHARS, INLINE_TOTAL_CHARS, MAX_SESSION_REFS, parseSessionRefs,
  type SessionRefDeps,
} from '../../../src/domain/sessions/session-reference.js';

const ID = (n: number) => `0f3c9a12-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CURRENT = 'current-session';
const NOW = new Date('2026-12-08T09:15:00.000Z');
const HUMAN = { currentSessionId: CURRENT, authoredBy: 'human' } as const;

function session(sessionId: string, label: string): Session {
  return {
    sessionId, projectId: 'orchard', channel: `web:${sessionId}`, backend: 'claude', kind: 'local', origin: 'direct',
    createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt: '2026-12-02T11:30:00.000Z', label, selection: null,
  } as Session;
}

let seq = 0;
function fixture() {
  const history = new ConversationHistoryRepo(path.join(STORE_DIR, `ref-tests-${++seq}`));
  const sessions = new Map<string, Session>();
  const running = new Set<string>();
  const deps: SessionRefDeps = {
    getSession: async (id) => sessions.get(id) ?? null,
    history,
    isRunning: (id) => running.has(id),
    now: () => NOW,
    attachmentsDir: path.join(WORKSPACE_DIR, `attachments-${seq}`),
  };
  /** A session with `turns` turns whose replies are `replyChars` long. */
  const add = async (id: string, label: string, turns: number, replyChars = 20) => {
    sessions.set(id, session(id, label));
    for (let i = 1; i <= turns; i += 1) {
      await history.appendUser(id, { text: `${label} ask ${i}` });
      await history.appendAssistant(id, { text: `${label} reply ${i} ${'r'.repeat(replyChars)}` });
    }
  };
  return { deps, add, running };
}

const link = (id: string, title = 'T') => `[${title}](cortex://session/${id})`;

// ── Parsing ──

test('links are found anywhere, deduplicated, without the current session, at most five', () => {
  const text = `see ${link(ID(1))} and cortex://session/${ID(2)}. Also ${link(ID(1))}\n\n${link(CURRENT)}`;
  assert.deepEqual(parseSessionRefs(text, CURRENT), [ID(1), ID(2)]);
  const many = Array.from({ length: 8 }, (_, i) => link(ID(i))).join('\n');
  assert.equal(parseSessionRefs(many).length, MAX_SESSION_REFS);
  assert.deepEqual(parseSessionRefs(`cortex://session/${ID(3)}#turn=4)`), [ID(3)], 'fragment and punctuation stop the id');
  assert.deepEqual(parseSessionRefs('cortex://sessions/abc https://example.com/session/x'), []);
});

test('clipMiddle keeps both ends within the limit', () => {
  const clipped = clipMiddle(`HEAD${'x'.repeat(5000)}TAIL`, 300);
  assert.ok(clipped.length <= 300);
  assert.ok(clipped.startsWith('HEAD') && clipped.endsWith('TAIL') && clipped.includes('characters omitted'));
  assert.equal(clipMiddle('short', 300), 'short');
});

// ── Expansion ──

test('no link, no current session, or a message Cortex wrote adds nothing', async () => {
  const { deps, add } = fixture();
  await add(ID(1), 'Linked', 1);
  assert.equal(await expandSessionRefs('plain message', HUMAN, deps), '');
  assert.equal(await expandSessionRefs(link(ID(1)), { currentSessionId: null, authoredBy: 'human' }, deps), '');
  assert.equal(await expandSessionRefs(link(ID(1)), { ...HUMAN, authoredBy: 'automatic' }, deps), '');
  assert.equal(fs.existsSync(path.join(deps.attachmentsDir, CURRENT)), false, 'no snapshot is written');
});

test('a short session is inlined whole and saved under the current session\'s attachments', async () => {
  const { deps, add, running } = fixture();
  await add(ID(1), 'Quota gate', 2);
  running.add(ID(1));
  const block = await expandSessionRefs(`compare with ${link(ID(1))}`, HUMAN, deps);
  assert.ok(block.startsWith('[Referenced sessions]'));
  assert.ok(block.endsWith('[/Referenced sessions]\n\n'));
  assert.match(block, /1\. "Quota gate" \(0f3c9a12-0000-4000-8000-000000000001, project orchard, 2 turns, still running\): full text below/);
  assert.ok(block.includes('Quota gate ask 2') && block.includes('Quota gate reply 2'));
  const file = /also saved at (\S+)/.exec(block)![1];
  assert.ok(file.startsWith(path.join(deps.attachmentsDir, CURRENT, 'refs', `${ID(1)}-`)));
  assert.ok(fs.readFileSync(file, 'utf8').includes('# Quota gate'));
});

test('a long session gets its first request, last three turns and the file path', async () => {
  const { deps, add } = fixture();
  await add(ID(1), 'Long run', 40, 1_000);
  const block = await expandSessionRefs(link(ID(1)), HUMAN, deps);
  assert.match(block, /too long to include whole\. First request and last turns below; full digest at (\S+)\./);
  const file = /full digest at (\S+)\. Read/.exec(block)![1];
  const digest = fs.readFileSync(file, 'utf8');
  assert.ok(digest.length > INLINE_DIGEST_CHARS && digest.includes('Long run reply 20'), 'the file holds every turn');
  assert.ok(block.includes('### First request') && block.includes('Long run ask 1\n'));
  for (const n of [38, 39, 40]) assert.ok(block.includes(`Long run ask ${n}`), `turn ${n}`);
  assert.ok(!block.includes('Long run ask 20\n'), 'the middle is left to the file');
  assert.ok(block.length < INLINE_DIGEST_CHARS + 1_000);
});

test('the message\'s inline budget is shared; references past it get only the path', async () => {
  const { deps, add } = fixture();
  for (const n of [1, 2, 3, 4]) await add(ID(n), `S${n}`, 7, 1_900); // each ~14K: whole, not past 16K
  const text = [1, 2, 3, 4].map(n => link(ID(n))).join('\n');
  const block = await expandSessionRefs(text, HUMAN, deps);
  const entries = block.split(/\n(?=\d\. )/).slice(1);
  assert.equal(entries.length, 4);
  assert.match(entries[0], /: full text below/);
  assert.match(entries[1], /: full text below/);
  assert.match(entries[2], /not inlined to keep this message short; digest \(\d+K chars\) at \S+\.md/);
  assert.match(entries[3], /not inlined/);
  assert.ok(block.length < INLINE_TOTAL_CHARS + 2_000);
});

test('a missing session is a one-line note, never an error', async () => {
  const { deps, add } = fixture();
  await add(ID(2), 'Present', 1);
  const block = await expandSessionRefs(`${link(ID(1))} ${link(ID(2))}`, HUMAN, deps);
  assert.match(block, /1\. Session 0f3c9a12-0000-4000-8000-000000000001 does not exist or was deleted\./);
  assert.match(block, /2\. "Present"/);
  const broken = { ...deps, history: { getHistory: async () => { throw new Error('disk gone'); } } };
  assert.match(await expandSessionRefs(link(ID(2)), HUMAN, broken), /could not be read \(disk gone\)/);
});

test('a clean session reads the snapshot from its own inputs/', async () => {
  const { deps, add } = fixture();
  await add(ID(1), 'Shared', 1);
  const workspace = createWorkspace('ref-clean');
  const block = await expandSessionRefs(link(ID(1)), { ...HUMAN, workspace }, deps);
  const file = /also saved at (\S+)/.exec(block)![1];
  assert.equal(path.dirname(file), path.join(workspace, 'inputs'));
  assert.ok(fs.readFileSync(file, 'utf8').includes('# Shared'));
});
