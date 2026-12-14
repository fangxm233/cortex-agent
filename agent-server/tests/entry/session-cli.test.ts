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
const W = 'ff66aa77-0000-4000-8000-000000000004';

function record(sessionId: string, projectId: string, label: string | null, lastUsedAt: string): Session {
  return {
    sessionId, projectId, channel: `web:${sessionId}`, backend: 'claude', kind: 'local', origin: 'direct',
    createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt, label, selection: null,
  } as Session;
}

let seq = 0;
async function fixture(): Promise<SessionCliDeps> {
  const history = new ConversationHistoryRepo(path.join(STORE_DIR, `session-cli-${++seq}`));
  await history.appendUser(A, { text: 'design the quota gate', ts: '2026-12-02T09:00:00.000Z' });
  await history.appendTool(A, { toolName: 'Bash', toolInput: 'ls', toolUseId: 'tu-1' });
  await history.appendToolResult(A, { toolUseId: 'tu-1', content: 'gate.ts\nnotes ```md```', isError: false });
  await history.appendAssistant(A, { text: 'gate designed' });
  await history.appendUser(A, { text: 'now ship it', ts: '2026-12-03T09:00:00.000Z' });
  await history.appendTool(A, { toolName: 'Bash', toolInput: 'deploy', toolUseId: 'tu-2' });
  await history.appendToolResult(A, { toolUseId: 'tu-2', content: 'x'.repeat(3000), isError: true });
  await history.appendAssistant(A, { text: 'shipped behind the flag' });
  await history.appendUser(B, { text: 'Codex rate limit triage' });
  await history.appendUser(C, { text: 'unrelated work' });
  await history.appendUser(W, { text: 'evaluate the quota gate', ts: '2026-12-02T12:00:00.000Z' });
  const sessions = [
    record(A, 'nimbus', 'Quota gate design', '2026-12-03T10:00:00.000Z'),
    { ...record(W, 'nimbus', 'cl-eval', '2026-12-02T12:00:00.000Z'), teamLeadId: A },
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
    positional: 'quota', project: 'nimbus', limit: 3, range: null,
    since: null, until: null, origin: null, tools: false, output: false, json: true,
  });
  const filtered = parseSessionArgs('search', ['--since', '7d', '--until', '2026-12-01', '--origin', 'worker']);
  assert.deepEqual([filtered.since, filtered.until, filtered.origin], ['7d', '2026-12-01', 'worker']);
  assert.throws(() => parseSessionArgs('search', ['--origin', 'human']), /Invalid --origin: 'human'/);
  assert.equal(parseSessionArgs('show', ['x', '--turns', '2', '--output']).output, true);
  assert.throws(() => parseSessionArgs('search', ['--output']), /Unknown option for 'search'/);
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
  assert.equal(byPrefix.sessions[0].hitCount, 0, 'an id match has no turns that say it');
  assert.equal(byPrefix.sessions[0].turns, 2);
});

test('search with no query lists recent sessions; --project and --limit narrow it', async () => {
  const deps = await fixture();
  const out = await runSessionCli(['search', '--project', 'nimbus', '--limit', '2'], deps);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout, [
    `${A}  2026-12-03 10:00 UTC  nimbus  2 turns  Quota gate design`,
    `${W}  2026-12-02 12:00 UTC  nimbus (worker)  1 turn  cl-eval`,
  ].join('\n'));
  const none = await runSessionCli(['search', 'zzz'], deps);
  assert.equal(none.stdout, "No session matches 'zzz'.");
  const unknown = await runSessionCli(['search', '--project', 'atlas'], deps);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /No sessions in project 'atlas'/);
  assert.match(unknown.stderr, /nimbus/);
});

test('search finds what a turn said and names the turns, most recent last', async () => {
  const deps = await fixture();
  const out = await runSessionCli(['search', 'BEHIND THE FLAG'], deps);
  assert.equal(out.stdout, [
    `${A}  2026-12-03 10:00 UTC  nimbus  2 turns  Quota gate design`,
    '  turn 2 · assistant · 2026-12-03 09:00 UTC: shipped behind the flag',
  ].join('\n'));
  const json = JSON.parse((await runSessionCli(['search', 'quota gate', '--json'], deps)).stdout);
  assert.deepEqual(json.sessions.map((s: any) => [s.sessionId, s.origin, s.hitCount]), [[A, 'direct', 1], [W, 'worker', 1]]);
  assert.deepEqual(json.sessions[0].hits[0], { turn: 1, role: 'user', ts: '2026-12-02T09:00:00.000Z', snippet: 'design the quota gate' });
  assert.equal((await runSessionCli(['search', 'gate.ts'], deps)).stdout, "No session matches 'gate.ts'.", 'tool output is not searched');
});

test('--since/--until keep sessions active in the window and only the turns inside it', async () => {
  const deps = await fixture();
  const ids = async (...args: string[]) =>
    JSON.parse((await runSessionCli(['search', ...args, '--json'], deps)).stdout).sessions.map((s: any) => s.sessionId);
  assert.deepEqual(await ids('--since', '2026-12-02'), [A, W, B]);
  assert.deepEqual(await ids('--since', '1d'), [], 'nothing was active in the last day');
  assert.equal((await runSessionCli(['search', '--since', '1d'], deps)).stdout, 'No session matches these filters.');
  assert.deepEqual(await ids('ship', '--since', '2026-12-03'), [A]);
  assert.deepEqual(await ids('ship', '--until', '2026-12-02'), [], 'the turn that says it falls after the window');
  const bad = await runSessionCli(['search', '--since', 'yesterday'], deps);
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stderr, /Invalid --since: 'yesterday'/);
  assert.match(bad.stderr, /7d/);
  assert.match((await runSessionCli(['search', '--since', '2026-12-03', '--until', '2026-12-02'], deps)).stderr, /is later than --until/);
});

test('--origin keeps one kind of session; a team worker is its own kind', async () => {
  const deps = await fixture();
  const ids = async (origin: string) =>
    JSON.parse((await runSessionCli(['search', '--origin', origin, '--json'], deps)).stdout).sessions.map((s: any) => s.sessionId);
  assert.deepEqual(await ids('worker'), [W]);
  assert.deepEqual(await ids('direct'), [A, B, C]);
  assert.match((await runSessionCli(['search', '--origin', 'bot'], deps)).stderr, /direct.*worker.*scheduled.*thread/s);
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

test('show --output prints each call\'s clipped output under it and needs --turns', async () => {
  const deps = await fixture();
  const out = await runSessionCli(['show', A, '--turns', '1-2', '--output'], deps);
  assert.equal(out.exitCode, 0);
  assert.ok(out.stdout.includes('- Bash: ls\n  output:\n  ````\n  gate.ts\n  notes ```md```\n  ````'), out.stdout);
  assert.match(out.stdout, /- Bash: deploy\n  error:\n  ```\n  x{1500}\n  … \[1000 chars omitted\] …\n  x{500}\n  ```/);
  const json = JSON.parse((await runSessionCli(['show', A, '--turns', '1', '--output', '--json'], deps)).stdout);
  assert.deepEqual(json.turns[0].toolCalls, [{ name: 'Bash', input: 'ls', output: { text: 'gate.ts\nnotes ```md```', isError: false } }]);
  const plain = await runSessionCli(['show', A, '--turns', '1', '--tools'], deps);
  assert.ok(!plain.stdout.includes('gate.ts'), 'without --output the digest stays as it was');
  const unranged = await runSessionCli(['show', A, '--output'], deps);
  assert.equal(unranged.exitCode, 1);
  assert.match(unranged.stderr, /--output needs --turns/);
});

test('show --output says when a call has no recorded output', async () => {
  const deps = await fixture();
  await (deps.history as ConversationHistoryRepo).appendTool(B, { toolName: 'Read', toolInput: 'notes.md' });
  const out = await runSessionCli(['show', B, '--turns', '1', '--output'], deps);
  assert.match(out.stdout, /- Read: notes\.md\n  \(no output recorded\)/);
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
