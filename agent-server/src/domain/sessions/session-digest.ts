import { resolveWorkspaceRelPath } from '@core/paths.js';
import type { AttachmentMeta } from '@core/types/agent-types.js';
import type { ConversationHistoryRepo, HistoryEvent } from '@store/conversation-history-repo.js';
import type { Session } from '@store/session-registry-repo.js';

// A session's digest: its conversation as plain markdown, built from the folded history read model
// (so a rewind or an edit shows what the session holds now). Only the main agent speaks in it:
// subagent rows, thinking and tool input/output are left out, and each turn's tool calls shrink to
// one line of counts. A session referenced from another conversation and `cortex session show`
// both print this.

export interface DigestMeta {
  sessionId: string;
  title: string;
  projectId: string;
  backend: string;
  model: string | null;
  createdAt: string;
  lastUsedAt: string;
  turns: number;
  running: boolean;
  snapshotAt: string;
}

export interface DigestUser {
  text: string;
  ts: string;
  origin: string | null;
  files: string[];
}

export interface DigestToolOutput {
  /** Clipped to its head and tail; see {@link clipToolOutput}. */
  text: string;
  isError: boolean;
}

export interface DigestToolCall {
  name: string;
  input: string;
  /** Present only when the history was read with tool output and the call has a recorded result. */
  output?: DigestToolOutput;
}

/** One user turn: the message that opened it and everything the main agent did in it. */
export interface DigestTurn {
  /** 1-based, as the digest numbers it. */
  number: number;
  /** Null for rows recorded before the first user message. */
  user: DigestUser | null;
  /** The agent's replies and resolved questions, in order. */
  replies: string[];
  tools: DigestToolCall[];
  /** Files the agent sent or showed in this turn. */
  files: string[];
}

/** Inclusive 1-based turn range; an absent bound is open. */
export interface DigestRange {
  from?: number;
  to?: number;
}

export interface DigestRenderOptions {
  /** List each tool call (name and input summary) instead of one line of counts. */
  tools?: boolean;
  /** Under each listed call, its recorded output (or a note that none was recorded). */
  output?: boolean;
}

const TITLE_CHARS = 80;
const TOOL_INPUT_CHARS = 200;
const NOTE_CHARS = 600;
const OUTPUT_HEAD_CHARS = 1500;
const OUTPUT_TAIL_CHARS = 500;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `2026-12-01T10:03:44.120Z` → `2026-12-01 10:03 UTC`. */
export function formatDigestTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso || '?';
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The session's label, else its first message, on one line. */
export function digestTitle(session: Pick<Session, 'label'>, events: readonly HistoryEvent[]): string {
  const label = session.label?.trim();
  if (label) return oneLine(label, TITLE_CHARS);
  const first = events.find(isMainUser)?.text?.trim();
  return first ? oneLine(first, TITLE_CHARS) : 'Untitled session';
}

function isMainUser(event: HistoryEvent): boolean {
  return event.type === 'user' && !event.subagentId;
}

export function countTurns(events: readonly HistoryEvent[]): number {
  let turns = 0;
  for (const event of events) if (isMainUser(event)) turns += 1;
  return turns;
}

export function digestMeta(
  session: Session,
  events: readonly HistoryEvent[],
  live: { running: boolean; now: Date },
): DigestMeta {
  return {
    sessionId: session.sessionId,
    title: digestTitle(session, events),
    projectId: session.projectId,
    backend: session.selection?.backend ?? session.backend,
    model: session.selection?.model ?? null,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    turns: countTurns(events),
    running: live.running,
    snapshotAt: live.now.toISOString(),
  };
}

/** A session record plus its folded history: what a digest is rendered from. */
export interface DigestSource {
  meta: DigestMeta;
  events: readonly HistoryEvent[];
}

/** Read the folded history. Without `toolOutput` it skips the tool DEBUG payloads — the model the
 *  transcript view shares; with it, every recorded tool result is read too. */
export async function loadDigestSource(
  session: Session,
  deps: { history: Pick<ConversationHistoryRepo, 'getHistory'>; running: boolean; now: Date; toolOutput?: boolean },
): Promise<DigestSource> {
  const history = await deps.history.getHistory(session.sessionId, { includeToolDebug: !!deps.toolOutput });
  const events = history?.events ?? [];
  return { meta: digestMeta(session, events, { running: deps.running, now: deps.now }), events };
}

// ── Turns ──────────────────────────────────────────────────────────

function filePath(file: AttachmentMeta): string {
  return resolveWorkspaceRelPath(file.path) ?? file.path;
}

function newTurn(turnIndex: number): DigestTurn {
  return { number: turnIndex + 1, user: null, replies: [], tools: [], files: [] };
}

function toolName(name: string): string {
  return name.replace(/^mcp__.+?__/, '');
}

function interactionNote(event: HistoryEvent): string | null {
  const text = event.text?.trim();
  if (!text) return null;
  const kind = event.kind ?? event.subtype ?? 'interaction';
  return `> [${kind}] ${oneLine(text, NOTE_CHARS)}`;
}

/** A tool result cut to its head and tail, which hold the command's echo and its verdict. */
export function clipToolOutput(text: string): string {
  const trimmed = text.trimEnd();
  const omitted = trimmed.length - OUTPUT_HEAD_CHARS - OUTPUT_TAIL_CHARS;
  if (omitted <= 0) return trimmed;
  return `${trimmed.slice(0, OUTPUT_HEAD_CHARS)}\n… [${omitted} chars omitted] …\n${trimmed.slice(-OUTPUT_TAIL_CHARS)}`;
}

type RowFolder = (turn: DigestTurn, event: HistoryEvent) => void;

const FOLD_ROW: Partial<Record<HistoryEvent['type'], RowFolder>> = {
  user: (turn, event) => {
    turn.user = {
      text: event.text ?? '',
      ts: event.ts,
      origin: event.systemOrigin ?? null,
      files: (event.attachments ?? []).map(filePath),
    };
  },
  assistant: (turn, event) => {
    if (event.noticeLevel) return; // Cortex's own status notices, not the agent speaking
    if (event.text?.trim()) turn.replies.push(event.text.trim());
    turn.files.push(...(event.attachments ?? []).map(filePath));
  },
  tool: (turn, event) => {
    const result = event.debug?.toolResult;
    turn.tools.push({
      name: toolName(event.toolName ?? ''),
      input: event.toolInput ?? '',
      ...(result ? { output: { text: clipToolOutput(result.content), isError: result.isError } } : {}),
    });
  },
  interaction: (turn, event) => {
    const note = interactionNote(event);
    if (note) turn.replies.push(note);
  },
};

/** The main agent's own row. A spawning call carries its child's id too, but also the spawn it
 *  made — that call is the main agent's; everything else with a subagent id is the child's. */
function isMainRow(event: HistoryEvent): boolean {
  return !event.subagentId || !!event.subagentSpawns?.length;
}

function inRange(number: number, range: DigestRange): boolean {
  return number >= (range.from ?? 1) && number <= (range.to ?? Number.POSITIVE_INFINITY);
}

/**
 * The main agent's turns, one at a time. Rows of a subagent, thinking and worker progress are
 * skipped; a turn outside `range` is folded but never yielded.
 */
export function* digestTurns(events: readonly HistoryEvent[], range: DigestRange = {}): Generator<DigestTurn> {
  let turn: DigestTurn | null = null;
  for (const event of events) {
    if (!isMainRow(event)) continue;
    const folder = FOLD_ROW[event.type];
    if (!folder) continue;
    if (!turn || event.turnIndex !== turn.number - 1) {
      if (turn && inRange(turn.number, range)) yield turn;
      turn = newTurn(event.turnIndex);
    }
    folder(turn, event);
  }
  if (turn && inRange(turn.number, range)) yield turn;
}

// ── Rendering ──────────────────────────────────────────────────────

export function renderDigestHeader(meta: DigestMeta): string {
  const engine = meta.model ? `${meta.backend}/${meta.model}` : meta.backend;
  const facts = [
    `session ${meta.sessionId}`,
    `project ${meta.projectId}`,
    engine,
    `created ${formatDigestTime(meta.createdAt)}`,
    `last used ${formatDigestTime(meta.lastUsedAt)}`,
    `${meta.turns} turn${meta.turns === 1 ? '' : 's'}`,
    `snapshot ${formatDigestTime(meta.snapshotAt)}`,
    ...(meta.running ? ['still running'] : []),
  ];
  return `# ${meta.title}\n${facts.join(' · ')}\n`;
}

/** The user half of a turn: heading, text and attached files. Empty for a turn with no user row. */
export function renderDigestUser(turn: DigestTurn): string {
  const user = turn.user;
  if (!user) return '';
  const who = user.origin ? `user (system: ${user.origin})` : 'user';
  const files = user.files.length ? `\nAttached: ${user.files.join(', ')}` : '';
  return `\n## Turn ${turn.number} · ${who} · ${formatDigestTime(user.ts)}\n${user.text.trim()}${files}\n`;
}

function toolCounts(tools: readonly DigestToolCall[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join(', ');
}

/** Text in a fence longer than any backtick run inside it, indented under its list item. */
function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [fence, ...text.split('\n'), fence].map(line => `  ${line}`).join('\n');
}

function toolLine(tool: DigestToolCall, withOutput: boolean): string {
  const call = `- ${tool.name}: ${oneLine(tool.input, TOOL_INPUT_CHARS)}`;
  if (!withOutput) return call;
  if (!tool.output) return `${call}\n  (no output recorded)`;
  if (!tool.output.text) return `${call}\n  ${tool.output.isError ? 'error' : 'output'}: (empty)`;
  return `${call}\n  ${tool.output.isError ? 'error' : 'output'}:\n${fenced(tool.output.text)}`;
}

function toolLines(tools: readonly DigestToolCall[], opts: DigestRenderOptions): string {
  if (tools.length === 0) return '';
  if (!opts.tools && !opts.output) return `_tools: ${toolCounts(tools)}_`;
  return `Tools:\n${tools.map(t => toolLine(t, !!opts.output)).join('\n')}`;
}

/** The agent half of a turn. Empty when the agent neither said nor did anything. */
export function renderDigestReplies(turn: DigestTurn, opts: DigestRenderOptions = {}): string {
  const parts = [
    turn.replies.join('\n\n'),
    toolLines(turn.tools, opts),
    turn.files.length ? `_files: ${turn.files.join(', ')}_` : '',
  ].filter(Boolean);
  if (parts.length === 0) return '';
  return `\n## Turn ${turn.number} · assistant\n${parts.join('\n')}\n`;
}

export function renderDigestTurn(turn: DigestTurn, opts: DigestRenderOptions = {}): string {
  return renderDigestUser(turn) + renderDigestReplies(turn, opts);
}

/** The whole digest as a sequence of chunks — the header, then one chunk per turn — so a caller can
 *  stream a long session to a file or stdout without holding it as one string. */
export function* renderDigest(
  source: DigestSource,
  opts: DigestRenderOptions & { range?: DigestRange } = {},
): Generator<string> {
  yield renderDigestHeader(source.meta);
  for (const turn of digestTurns(source.events, opts.range)) yield renderDigestTurn(turn, opts);
}
