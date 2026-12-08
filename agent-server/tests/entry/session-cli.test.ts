import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STORE_DIR } from '../../src/core/paths.js';
import { ConversationHistoryRepo } from '../../src/store/conversation-history-repo.js';
import { readSessionsReadOnly, SessionRegistryRepo, type Session } from '../../src/store/session-registry-repo.js';
import {
  parseSessionArgs, parseTurnRange, resolveSessionRef, runSessionCli, sessionLink, type SessionCliDeps,
} from '../../src/entry/session-cli.js';
import { runCli } from '../../src/entry/cli.js';

const A = 'aa11bb22-0000-4000-8000-000000000001';
const B = 'aa11cc33-0000-4000-8000-000000000002';
const C = 'dd44ee55-0000-4000-8000-000000000003';

function record(sessionId: string, projectId: string, label: string | null, lastUsedAt: string): Session {
  return {
    sessionId, projectId, channel: `web:${sessionId}`, backend: 'claude', kind: 'local', origin: 'direct',
    createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt, label, selection: null,
  } as Session;
}

let seq = 0;
async function fixture(): Promise<SessionCliDeps> {
  const history = new ConversationHistoryRepo(path.join(STORE_DIR, `session-cli-${++seq}`));
  await history.appendUser(A, { text: 'design the quota gate' });
  await history.appendTool(A, { toolName: 'Bash', toolInput: 'ls' });
  await history.appendAssistant(A, { text: 'gate designed' });
  await history.appendUser(A, { text: 'now ship it' });
  await history.appendAssistant(A, { text: 'shipped' });
  await history.appendUser(B, { text: 'Codex rate limit triage' });
  await history.appendUser(C, { text: 'unrelated work' });
  const sessions = [
    record(A, 'nimbus', 'Quota gate design', '2026-12-03T10:00:00.000Z'),
    record(B, 'nimbus', null, '2026-12-02T10:00:00.000Z'),
    record(C, 'orchard', 'Paper figures', '2026-12-01T10:00:00.000Z'),
  ];
  return { listSessions: async () => sessions, history, now: () => new Date('2026-12-08T09:00:00.000Z') };
}

// ── Arguments ──

test('--turns accepts a range, a single turn and open ends; anything else lists the forms', () => {
  assert.deepEqual(parseTurnRange('3-7'), { from: 3, to: 7 });
  assert.deepEqual(parseTurnRange('3'), { from: 3, to: 3 });
  assert.deepEqual(parseTurnRange('3-'), { from: 3 });
  assert.deepEqual(parseTurnRange('-7'), { to: 7 });
  for (const bad of ['', '-', '0-2', '7-3', 'a-b', '1-2-3']) assert.throws(() => parseTurnRange(bad), /Invalid --turns/, bad);
});

test('flags are checked per subcommand', () => {
  assert.deepEqual(parseSessionArgs('search', ['quota', '--project', 'nimbus', '--limit', '3', '--json']), {
    positional: 'quota', project: 'nimbus', limit: 3, range: null, tools: false, json: true,
  });
  assert.throws(() => parseSessionArgs('search', ['--tools']), /Unknown option for 'search': '--tools'/);
  assert.throws(() => parseSessionArgs('show', ['x', '--limit', '2']), /Unknown option for 'show'/);
  assert.throws(() => parseSessionArgs('search', ['--limit']), /Missing value for --limit/);
  assert.throws(() => parseSessionArgs('search', ['--limit', '0']), /Invalid --limit/);
  assert.throws(() => parseSessionArgs('show', ['a', 'b']), /Unexpected argument: 'b'/);
  assert.deepEqual(parseSessionArgs('show', ['x', '--turns', '-2']).range, { to: 2 });
});

test('a link strips what would break markdown and caps the title', () => {
  assert.equal(sessionLink('a [b]\nc', A), `[a b c](cortex://session/${A})`);
  assert.equal(sessionLink('x'.repeat(200), A).length, `[](cortex://session/${A})`.length + 80);
});

test('an unknown or missing subcommand exits non-zero with the valid ones', async () => {
  const deps = await fixture();
  const unknown = await runSessionCli(['list'], deps);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /Unknown subcommand: 'list'/);
  assert.match(unknown.stderr, /search/);
  assert.equal((await runSessionCli([], deps)).exitCode, 1);
  const help = await runSessionCli(['--help'], deps);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /cortex session show 0f3c9a12 --turns 10- --tools/);
});

test('`cortex session` is wired into the top-level CLI', async () => {
  const help = await runCli(['session', '--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /cortex session search/);
});

// ── search ──

test('search matches the title (label or first message) or an id prefix, most recent first', async () => {
  const deps = await fixture();
  const byTitle = JSON.parse((await runSessionCli(['search', 'RATE LIMIT', '--json'], deps)).stdout);
  assert.deepEqual(byTitle.sessions.map((s: any) => s.sessionId), [B]);
  assert.equal(byTitle.sessions[0].title, 'Codex rate limit triage');
  assert.equal(byTitle.sessions[0].link, `[Codex rate limit triage](cortex://session/${B})`);
  const byPrefix = JSON.parse((await runSessionCli(['search', 'aa11', '--json'], deps)).stdout);
  assert.deepEqual(byPrefix.sessions.map((s: any) => s.sessionId), [A, B]);
  assert.equal(byPrefix.sessions[0].turns, 2);
});

test('search with no query lists recent sessions; --project and --limit narrow it', async () => {
  const deps = await fixture();
  const out = await runSessionCli(['search', '--project', 'nimbus', '--limit', '1'], deps);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, `${A}  2026-12-03 10:00 UTC  nimbus  2 turns  Quota gate design`);
  const none = await runSessionCli(['search', 'zzz'], deps);
  assert.equal(none.stdout, "No session matches 'zzz'.");
  const unknown = await runSessionCli(['search', '--project', 'atlas'], deps);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /No sessions in project 'atlas'/);
  assert.match(unknown.stderr, /nimbus/);
});

// ── show ──

test('show resolves a unique prefix and prints the digest', async () => {
  const deps = await fixture();
  const out = await runSessionCli(['show', 'aa11b'], deps);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /^# Quota gate design\nsession aa11bb22-.* · 2 turns ·/);
  assert.match(out.stdout, /## Turn 1 · assistant\ngate designed\n_tools: Bash_/);
  const range = await runSessionCli(['show', A, '--turns', '2'], deps);
  assert.ok(!range.stdout.includes('design the quota gate\n') && range.stdout.includes('now ship it'));
});

test('show refuses an ambiguous or unknown prefix, naming what it matched', async () => {
  const deps = await fixture();
  const ambiguous = await runSessionCli(['show', 'aa11'], deps);
  assert.equal(ambiguous.exitCode, 1);
  assert.match(ambiguous.stderr, /'aa11' matches 2 sessions/);
  assert.ok(ambiguous.stderr.includes(A) && ambiguous.stderr.includes(B));
  assert.match((await runSessionCli(['show', 'ffff'], deps)).stderr, /No session matches 'ffff'/);
  assert.match((await runSessionCli(['show'], deps)).stderr, /'show' takes one session id/);
  assert.throws(() => resolveSessionRef([], 'x'), /No session matches/);
});

test('show --json gives the header, a link and per-turn tool counts or calls', async () => {
  const deps = await fixture();
  const counted = JSON.parse((await runSessionCli(['show', A, '--json'], deps)).stdout);
  assert.equal(counted.ok, true);
  assert.equal(counted.session.turns, 2);
  assert.equal(counted.link, `[Quota gate design](cortex://session/${A})`);
  assert.deepEqual(counted.turns[0].toolCounts, { Bash: 1 });
  assert.equal(counted.turns[0].user.text, 'design the quota gate');
  const listed = JSON.parse((await runSessionCli(['show', A, '--json', '--tools', '--turns', '1'], deps)).stdout);
  assert.deepEqual(listed.turns.map((t: any) => t.toolCalls), [[{ name: 'Bash', input: 'ls' }]]);
});

// ── The registry, read without touching it ──

test('the read-only registry skips a torn last line and writes nothing', async () => {
  const file = path.join(STORE_DIR, 'readonly-registry', 'session-registry.jsonl');
  const repo = new SessionRegistryRepo(file);
  await repo.registerSession({ sessionId: A, channel: 'web:a', backend: 'claude', kind: 'local', label: 'one' });
  await repo.registerSession({ sessionId: B, channel: 'web:b', backend: 'claude', kind: 'local', label: 'two' });
  fs.appendFileSync(file, '{"v":1,"op":"put","id":"half-writ');
  const before = fs.readFileSync(file, 'utf8');
  const sessions = await readSessionsReadOnly(file);
  assert.deepEqual(sessions.map(s => s.sessionId).sort(), [A, B]);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the torn tail is left for the server');
  const missing = path.join(STORE_DIR, 'readonly-registry', 'absent.jsonl');
  assert.deepEqual(await readSessionsReadOnly(missing), []);
  assert.equal(fs.existsSync(missing), false);
});
