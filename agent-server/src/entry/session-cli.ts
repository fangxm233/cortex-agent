import { formatError, type CliResult } from '@core/cli-utils.js';
import { conversationHistory, type ConversationHistoryRepo } from '@store/conversation-history-repo.js';
import { readSessionsReadOnly, type Session } from '@store/session-registry-repo.js';
import {
  digestTurns, formatDigestTime, loadDigestSource, renderDigest, type DigestRange, type DigestSource, type DigestTurn,
} from '@domain/sessions/session-digest.js';
import { getSessionHelp } from './cli-help.js';

// `cortex session` finds and prints earlier Cortex sessions, for an agent working from Bash or a
// person at a terminal. It reads the session registry and the conversation histories directly,
// never writing either, so it works with or without a running server. `show` prints the same digest
// a referenced session hands the agent.

const COMMANDS = ['search', 'show'] as const;
type Command = typeof COMMANDS[number];

const DEFAULT_LIMIT = 10;

interface Parsed {
  positional: string | null;
  project: string | null;
  limit: number;
  range: DigestRange | null;
  tools: boolean;
  json: boolean;
}

export interface SessionCliDeps {
  listSessions: () => Promise<Session[]>;
  history: Pick<ConversationHistoryRepo, 'getHistory' | 'getFirstUserText'>;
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
  search: ['--project', '--limit', '--json'],
  show: ['--turns', '--tools', '--json'],
};
const VALUE_FLAGS = new Set(['--project', '--limit', '--turns']);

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

function applyValue(parsed: Parsed, flag: string, value: string): void {
  if (flag === '--project') parsed.project = value;
  else if (flag === '--limit') parsed.limit = parseLimit(value);
  else parsed.range = parseTurnRange(value);
}

function readValue(args: string[], i: number): string {
  const value = args[i + 1];
  if (value === undefined || (value.startsWith('--') && value !== '--')) throw new UsageError(`Missing value for ${args[i]}.`);
  return value;
}

export function parseSessionArgs(command: Command, args: string[]): Parsed {
  const parsed: Parsed = { positional: null, project: null, limit: DEFAULT_LIMIT, range: null, tools: false, json: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      if (parsed.positional !== null) throw new UsageError(`Unexpected argument: '${arg}'.`, undefined, `cortex session ${command} --help`);
      parsed.positional = arg;
      continue;
    }
    if (!COMMAND_FLAGS[command].includes(arg)) throw new UsageError(`Unknown option for '${command}': '${arg}'.`, COMMAND_FLAGS[command]);
    if (VALUE_FLAGS.has(arg)) applyValue(parsed, arg, readValue(args, i++));
    else parsed[arg === '--tools' ? 'tools' : 'json'] = true;
  }
  return parsed;
}

// ── search ─────────────────────────────────────────────────────────

interface SearchRow {
  sessionId: string;
  title: string;
  projectId: string;
  origin: string;
  createdAt: string;
  lastUsedAt: string;
  turns: number;
  link: string;
}

/** A markdown link the Web UI shows as a chip; brackets and line breaks would break it. */
export function sessionLink(title: string, sessionId: string): string {
  const safe = title.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || sessionId;
  return `[${safe}](cortex://session/${sessionId})`;
}

/** Title (label, else first message) contains the query, or the id starts with it. */
async function matchesQuery(session: Session, query: string, deps: SessionCliDeps): Promise<boolean> {
  if (!query || session.sessionId.toLowerCase().startsWith(query)) return true;
  const label = session.label?.trim();
  const title = label || await deps.history.getFirstUserText(session.sessionId).catch(() => null) || '';
  return title.toLowerCase().includes(query);
}

async function loadSource(session: Session, deps: SessionCliDeps): Promise<DigestSource> {
  return loadDigestSource(session, { history: deps.history, running: false, now: deps.now() });
}

async function searchRow(session: Session, deps: SessionCliDeps): Promise<SearchRow> {
  const { meta } = await loadSource(session, deps);
  return {
    sessionId: session.sessionId,
    title: meta.title,
    projectId: session.projectId,
    origin: session.origin ?? 'direct',
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    turns: meta.turns,
    link: sessionLink(meta.title, session.sessionId),
  };
}

/** The sessions `--project` keeps; a project no session belongs to is an error naming the ones that exist. */
function inProject(sessions: Session[], project: string | null): Session[] {
  if (!project) return sessions;
  const scoped = sessions.filter(s => s.projectId === project);
  if (scoped.length > 0) return scoped;
  throw new UsageError(`No sessions in project '${project}'.`, [...new Set(sessions.map(s => s.projectId))].sort());
}

async function runSearch(parsed: Parsed, deps: SessionCliDeps): Promise<string> {
  const query = (parsed.positional ?? '').trim().toLowerCase();
  const sessions = inProject(await deps.listSessions(), parsed.project);
  const rows: SearchRow[] = [];
  for (const session of sessions) {
    if (rows.length >= parsed.limit) break;
    if (await matchesQuery(session, query, deps)) rows.push(await searchRow(session, deps));
  }
  if (parsed.json) return JSON.stringify({ ok: true, query: parsed.positional ?? '', count: rows.length, sessions: rows }, null, 2);
  if (rows.length === 0) return `No session matches '${parsed.positional ?? ''}'.`;
  return rows.map(r => `${r.sessionId}  ${formatDigestTime(r.lastUsedAt)}  ${r.projectId}  ${r.turns} turn${r.turns === 1 ? '' : 's'}  ${r.title}`).join('\n');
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
  const session = resolveSessionRef(await deps.listSessions(), parsed.positional);
  const source = await loadSource(session, deps);
  const range = parsed.range ?? {};
  if (!parsed.json) return [...renderDigest(source, { tools: parsed.tools, range })].join('');
  const turns = [...digestTurns(source.events, range)].map(turn => jsonTurn(turn, parsed.tools));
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
