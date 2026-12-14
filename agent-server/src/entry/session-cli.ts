import { promises as fsp } from 'node:fs';
import { formatError, type CliResult } from '@core/cli-utils.js';
import { conversationHistory, type ConversationHistoryRepo } from '@store/conversation-history-repo.js';
import { readSessionsReadOnly, type Session } from '@store/session-registry-repo.js';
import {
  digestTurns, formatDigestTime, loadDigestSource, renderDigest, type DigestRange, type DigestSource, type DigestTurn,
} from '@domain/sessions/session-digest.js';
import {
  findTurnHits, overlapsWindow, parseTimeBound, rawTextMayMatch, sessionSource, SESSION_SOURCES,
  type SessionSource, type TimeWindow, type TurnHit, type TurnHits,
} from '@domain/sessions/session-search.js';
import { getSessionHelp } from './cli-help.js';

// `cortex session` finds and prints earlier Cortex sessions, for an agent working from Bash or a
// person at a terminal. It reads the session registry and the conversation histories directly,
// never writing either, so it works with or without a running server. `search` matches titles and
// what was said in each turn; `show` prints the same digest a referenced session hands the agent,
// optionally with each tool call's output.

const COMMANDS = ['search', 'show'] as const;
type Command = typeof COMMANDS[number];

const DEFAULT_LIMIT = 10;

interface Parsed {
  positional: string | null;
  project: string | null;
  limit: number;
  range: DigestRange | null;
  /** Raw `--since` / `--until`; relative ones resolve against the run's clock. */
  since: string | null;
  until: string | null;
  origin: SessionSource | null;
  tools: boolean;
  output: boolean;
  json: boolean;
}

export interface SessionCliDeps {
  listSessions: () => Promise<Session[]>;
  history: Pick<ConversationHistoryRepo, 'getHistory' | 'getFirstUserText' | 'historyFilePath'>;
  now: () => Date;
}

function defaultDeps(): SessionCliDeps {
  return { listSessions: () => readSessionsReadOnly(), history: conversationHistory, now: () => new Date() };
}

class UsageError extends Error {
  constructor(message: string, readonly validValues?: string[], readonly hint = 'cortex session --help') {
    super(message);
  }
}

// ── Arguments ──────────────────────────────────────────────────────

const COMMAND_FLAGS: Record<Command, string[]> = {
  search: ['--project', '--limit', '--since', '--until', '--origin', '--json'],
  show: ['--turns', '--tools', '--output', '--json'],
};

/** `3-7`, `3`, `3-` (to the end) or `-7` (from the start); turns are numbered from 1. */
export function parseTurnRange(value: string): DigestRange {
  const match = /^(\d*)(-?)(\d*)$/.exec(value.trim());
  const from = match?.[1] ? Number(match[1]) : undefined;
  const to = match?.[2] ? (match[3] ? Number(match[3]) : undefined) : from;
  const valid = match && (from !== undefined || to !== undefined) && from !== 0 && to !== 0
    && (from === undefined || to === undefined || from <= to);
  if (!valid) throw new UsageError(`Invalid --turns: '${value}'.`, ['3-7', '3', '3-', '-7']);
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

function parseLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError(`Invalid --limit: '${value}'. Use a positive integer.`);
  return limit;
}

function parseOrigin(value: string): SessionSource {
  if ((SESSION_SOURCES as readonly string[]).includes(value)) return value as SessionSource;
  throw new UsageError(`Invalid --origin: '${value}'.`, [...SESSION_SOURCES]);
}

const VALUE_FLAGS: Record<string, (parsed: Parsed, value: string) => void> = {
  '--project': (parsed, value) => { parsed.project = value; },
  '--limit': (parsed, value) => { parsed.limit = parseLimit(value); },
  '--turns': (parsed, value) => { parsed.range = parseTurnRange(value); },
  '--since': (parsed, value) => { parsed.since = value; },
  '--until': (parsed, value) => { parsed.until = value; },
  '--origin': (parsed, value) => { parsed.origin = parseOrigin(value); },
};
const SWITCH_FLAGS: Record<string, 'tools' | 'output' | 'json'> = { '--tools': 'tools', '--output': 'output', '--json': 'json' };

function readValue(args: string[], i: number): string {
  const value = args[i + 1];
  if (value === undefined || (value.startsWith('--') && value !== '--')) throw new UsageError(`Missing value for ${args[i]}.`);
  return value;
}

function emptyParsed(): Parsed {
  return {
    positional: null, project: null, limit: DEFAULT_LIMIT, range: null,
    since: null, until: null, origin: null, tools: false, output: false, json: false,
  };
}

export function parseSessionArgs(command: Command, args: string[]): Parsed {
  const parsed = emptyParsed();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      if (parsed.positional !== null) throw new UsageError(`Unexpected argument: '${arg}'.`, undefined, `cortex session ${command} --help`);
      parsed.positional = arg;
      continue;
    }
    if (!COMMAND_FLAGS[command].includes(arg)) throw new UsageError(`Unknown option for '${command}': '${arg}'.`, COMMAND_FLAGS[command]);
    const setValue = VALUE_FLAGS[arg];
    if (setValue) setValue(parsed, readValue(args, i++));
    else parsed[SWITCH_FLAGS[arg]] = true;
  }
  return parsed;
}

// ── search ─────────────────────────────────────────────────────────

interface SearchRow {
  sessionId: string;
  title: string;
  projectId: string;
  origin: SessionSource;
  createdAt: string;
  lastUsedAt: string;
  turns: number;
  link: string;
  /** With a query: every turn that says it, and the most recent of them. */
  hitCount?: number;
  hits?: TurnHit[];
}

interface SearchFilter {
  query: string;
  window: TimeWindow;
  origin: SessionSource | null;
}

/** A markdown link the Web UI shows as a chip; brackets and line breaks would break it. */
export function sessionLink(title: string, sessionId: string): string {
  const safe = title.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || sessionId;
  return `[${safe}](cortex://session/${sessionId})`;
}

function timeBound(value: string | null, edge: 'since' | 'until', now: Date): number | null {
  if (value === null) return null;
  const ms = parseTimeBound(value, edge, now);
  if (ms === null) throw new UsageError(`Invalid --${edge}: '${value}'.`, ['7d', '12h', '2026-12-01', '2026-12-01T15:00:00Z']);
  return ms;
}

function searchFilter(parsed: Parsed, now: Date): SearchFilter {
  const window = { since: timeBound(parsed.since, 'since', now), until: timeBound(parsed.until, 'until', now) };
  if (window.since !== null && window.until !== null && window.since > window.until) {
    throw new UsageError(`--since '${parsed.since}' is later than --until '${parsed.until}'.`);
  }
  return { query: (parsed.positional ?? '').trim(), window, origin: parsed.origin };
}

function keeps(session: Session, filter: SearchFilter): boolean {
  return overlapsWindow(session, filter.window) && (!filter.origin || sessionSource(session) === filter.origin);
}

/** Title (label, else first message) contains the query, or the id starts with it. */
async function titleMatches(session: Session, query: string, deps: SessionCliDeps): Promise<boolean> {
  const needle = query.toLowerCase();
  if (session.sessionId.toLowerCase().startsWith(needle)) return true;
  const label = session.label?.trim();
  const title = label || await deps.history.getFirstUserText(session.sessionId).catch(() => null) || '';
  return title.toLowerCase().includes(needle);
}

/** The cheap scan of the history file that decides whether folding it is worth it. */
async function textMayMatch(session: Session, query: string, deps: SessionCliDeps): Promise<boolean> {
  const raw = await fsp.readFile(deps.history.historyFilePath(session.sessionId), 'latin1').catch(() => null);
  return raw !== null && rawTextMayMatch(raw, query);
}

async function loadSource(session: Session, deps: SessionCliDeps, toolOutput = false): Promise<DigestSource> {
  return loadDigestSource(session, { history: deps.history, running: false, now: deps.now(), toolOutput });
}

function searchRow(session: Session, { meta }: DigestSource, hits: TurnHits | null): SearchRow {
  return {
    sessionId: session.sessionId,
    title: meta.title,
    projectId: session.projectId,
    origin: sessionSource(session),
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    turns: meta.turns,
    link: sessionLink(meta.title, session.sessionId),
    ...(hits ? { hitCount: hits.count, hits: hits.hits } : {}),
  };
}

/** The session's row when it matches the query by title or by what its turns say; null otherwise. */
async function searchSession(session: Session, filter: SearchFilter, deps: SessionCliDeps): Promise<SearchRow | null> {
  if (!filter.query) return searchRow(session, await loadSource(session, deps), null);
  const [titled, mayHit] = await Promise.all([
    titleMatches(session, filter.query, deps),
    textMayMatch(session, filter.query, deps),
  ]);
  if (!titled && !mayHit) return null;
  const source = await loadSource(session, deps);
  const hits = mayHit ? findTurnHits(source.events, filter.query, filter.window) : { count: 0, hits: [] };
  return titled || hits.count > 0 ? searchRow(session, source, hits) : null;
}

/** The sessions `--project` keeps; a project no session belongs to is an error naming the ones that exist. */
function inProject(sessions: Session[], project: string | null): Session[] {
  if (!project) return sessions;
  const scoped = sessions.filter(s => s.projectId === project);
  if (scoped.length > 0) return scoped;
  throw new UsageError(`No sessions in project '${project}'.`, [...new Set(sessions.map(s => s.projectId))].sort());
}

function rowHeader(row: SearchRow): string {
  const project = row.origin === 'direct' ? row.projectId : `${row.projectId} (${row.origin})`;
  return `${row.sessionId}  ${formatDigestTime(row.lastUsedAt)}  ${project}  ${row.turns} turn${row.turns === 1 ? '' : 's'}  ${row.title}`;
}

function hitLine(hit: TurnHit): string {
  const who = hit.role === 'user' && hit.systemOrigin ? `user (system: ${hit.systemOrigin})` : hit.role;
  return `  turn ${hit.turn} · ${who}${hit.ts ? ` · ${formatDigestTime(hit.ts)}` : ''}: ${hit.snippet}`;
}

function hitLines(row: SearchRow): string[] {
  const hits = row.hits ?? [];
  const lines = hits.map(hitLine);
  const earlier = (row.hitCount ?? 0) - hits.length;
  return earlier > 0 ? [`  … ${earlier} earlier matching turn${earlier === 1 ? '' : 's'}`, ...lines] : lines;
}

async function runSearch(parsed: Parsed, deps: SessionCliDeps): Promise<string> {
  const filter = searchFilter(parsed, deps.now());
  const sessions = inProject(await deps.listSessions(), parsed.project).filter(s => keeps(s, filter));
  const rows: SearchRow[] = [];
  for (const session of sessions) {
    if (rows.length >= parsed.limit) break;
    const row = await searchSession(session, filter, deps);
    if (row) rows.push(row);
  }
  if (parsed.json) return JSON.stringify({ ok: true, query: parsed.positional ?? '', count: rows.length, sessions: rows }, null, 2);
  if (rows.length === 0) return parsed.positional ? `No session matches '${parsed.positional}'.` : 'No session matches these filters.';
  return rows.flatMap(row => [rowHeader(row), ...hitLines(row)]).join('\n');
}

// ── show ───────────────────────────────────────────────────────────

/** The one session an id or unique id prefix names. */
export function resolveSessionRef(sessions: readonly Session[], ref: string): Session {
  const exact = sessions.find(s => s.sessionId === ref);
  if (exact) return exact;
  const matches = sessions.filter(s => s.sessionId.startsWith(ref));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new UsageError(`No session matches '${ref}'.`, undefined, 'cortex session search <query>');
  const listed = matches.slice(0, 10).map(s => `${s.sessionId} (${s.label ?? 'untitled'})`);
  throw new UsageError(`'${ref}' matches ${matches.length} sessions; give more of the id.`, listed);
}

function toolCounts(turn: DigestTurn): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const tool of turn.tools) counts[tool.name] = (counts[tool.name] ?? 0) + 1;
  return counts;
}

function jsonTurn(turn: DigestTurn, tools: boolean): Record<string, unknown> {
  const { tools: calls, ...rest } = turn;
  return { ...rest, ...(tools ? { toolCalls: calls } : { toolCounts: toolCounts(turn) }) };
}

async function runShow(parsed: Parsed, deps: SessionCliDeps): Promise<string> {
  if (!parsed.positional) throw new UsageError("'show' takes one session id or unique id prefix.", undefined, 'cortex session show <id>');
  if (parsed.output && !parsed.range) {
    throw new UsageError('--output needs --turns: pick the turns whose tool output to read.', undefined, 'cortex session show <id> --turns 3 --output');
  }
  const session = resolveSessionRef(await deps.listSessions(), parsed.positional);
  const source = await loadSource(session, deps, parsed.output);
  const range = parsed.range ?? {};
  const listed = parsed.tools || parsed.output;
  if (!parsed.json) return [...renderDigest(source, { tools: listed, output: parsed.output, range })].join('');
  const turns = [...digestTurns(source.events, range)].map(turn => jsonTurn(turn, listed));
  return JSON.stringify({ ok: true, session: source.meta, link: sessionLink(source.meta.title, session.sessionId), turns }, null, 2);
}

// ── Entry ──────────────────────────────────────────────────────────

const HANDLERS: Record<Command, (parsed: Parsed, deps: SessionCliDeps) => Promise<string>> = {
  search: runSearch,
  show: runShow,
};

function fail(message: string, validValues?: string[], hint?: string): CliResult {
  return { exitCode: 1, stdout: '', stderr: formatError(message, { validValues, hint }) };
}

/** `cortex session <search|show>` — find earlier sessions and print their digests. */
export async function runSessionCli(args: string[], deps: SessionCliDeps = defaultDeps()): Promise<CliResult> {
  if (args.includes('--help') || args.includes('-h')) return { exitCode: 0, stdout: getSessionHelp(), stderr: '' };
  const [command, ...rest] = args;
  if (!command) return fail("Missing subcommand for 'session'.", [...COMMANDS]);
  if (!(COMMANDS as readonly string[]).includes(command)) return fail(`Unknown subcommand: '${command}'.`, [...COMMANDS]);
  try {
    const parsed = parseSessionArgs(command as Command, rest);
    return { exitCode: 0, stdout: await HANDLERS[command as Command](parsed, deps), stderr: '' };
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message, error.validValues, error.hint);
    return fail((error as Error).message);
  }
}
