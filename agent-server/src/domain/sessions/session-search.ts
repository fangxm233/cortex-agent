import type { HistoryEvent } from '@store/conversation-history-repo.js';
import type { Session } from '@store/session-registry-repo.js';
import { digestTurns, type DigestTurn } from './session-digest.js';

// Content search over earlier sessions: which turns of a session say the query, in the user's
// message or the main agent's replies (never tool input/output or thinking). A raw scan of the
// history file comes first so only sessions that can match are folded; then the folded turns give
// the turn numbers and snippets. Times are UTC, as the digest prints them.

/** Inclusive epoch-ms bounds; null is open. */
export interface TimeWindow {
  since: number | null;
  until: number | null;
}

export const OPEN_WINDOW: TimeWindow = { since: null, until: null };

/** At most this many matching turns are kept per session: the most recent ones. */
export const MAX_TURN_HITS = 10;
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 80;

// ── Time bounds ────────────────────────────────────────────────────

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000 };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `7d`, `12h`, a UTC day `2026-12-01` (as `until`, through its last millisecond) or an ISO time,
 *  in epoch ms; null when the value is none of these. */
export function parseTimeBound(value: string, edge: 'since' | 'until', now: Date): number | null {
  const relative = /^(\d+)([dh])$/.exec(value.trim());
  if (relative) return now.getTime() - Number(relative[1]) * UNIT_MS[relative[2]];
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(DAY.test(value) ? `${value}T00:00:00.000Z` : value);
  if (!Number.isFinite(ms)) return null;
  return DAY.test(value) && edge === 'until' ? ms + UNIT_MS.d - 1 : ms;
}

function within(ms: number, window: TimeWindow): boolean {
  return (window.since === null || ms >= window.since) && (window.until === null || ms <= window.until);
}

/** The session was active at some point inside the window. */
export function overlapsWindow(session: Pick<Session, 'createdAt' | 'lastUsedAt'>, window: TimeWindow): boolean {
  if (window.since !== null && Date.parse(session.lastUsedAt) < window.since) return false;
  return window.until === null || Date.parse(session.createdAt) <= window.until;
}

// ── Origin ─────────────────────────────────────────────────────────

export const SESSION_SOURCES = ['direct', 'worker', 'scheduled', 'thread'] as const;
export type SessionSource = typeof SESSION_SOURCES[number];

/** Who opened the session: a team worker (it has a lead), else its recorded origin. */
export function sessionSource(session: Pick<Session, 'origin' | 'teamLeadId'>): SessionSource {
  if (session.teamLeadId) return 'worker';
  return session.origin ?? 'direct';
}

// ── Raw prefilter ──────────────────────────────────────────────────

const TEXT_LINE = /^\{"type":"(?:user|assistant|interaction)"/;

/** The query as it appears in a history line read as latin1: JSON-escaped, UTF-8 bytes. */
function rawPattern(query: string): RegExp {
  const escaped = Buffer.from(JSON.stringify(query).slice(1, -1), 'utf8').toString('latin1');
  return new RegExp(escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
}

/** Whether a history file's text (read as latin1) has the query on a user, assistant or interaction
 *  line. A superset of the folded match: it still counts subagent rows and rewound turns. */
export function rawTextMayMatch(raw: string, query: string): boolean {
  const pattern = rawPattern(query);
  for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) {
    const start = raw.lastIndexOf('\n', match.index) + 1;
    if (TEXT_LINE.test(raw.slice(start, start + 32))) return true;
    const end = raw.indexOf('\n', match.index);
    if (end < 0) return false;
    pattern.lastIndex = end + 1;
  }
  return false;
}

// ── Turn hits ──────────────────────────────────────────────────────

export interface TurnHit {
  turn: number;
  role: 'user' | 'assistant';
  /** Set when Cortex wrote the turn's user message (a worker report, a task callback…), not a person. */
  systemOrigin?: string;
  /** When the turn's user message arrived; null for rows before the first one. */
  ts: string | null;
  snippet: string;
}

export interface TurnHits {
  /** Every matching turn inside the window. */
  count: number;
  /** The most recent {@link MAX_TURN_HITS} of them, oldest first. */
  hits: TurnHit[];
}

/** The text around the match on one line, with `…` where it was cut. */
export function snippetAround(text: string, index: number, length: number): string {
  const from = Math.max(0, index - SNIPPET_BEFORE);
  const to = Math.min(text.length, index + length + SNIPPET_AFTER);
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`;
}

function turnHit(turn: DigestTurn, needle: string): TurnHit | null {
  const sides: Array<[TurnHit['role'], string]> = [
    ['user', turn.user?.text ?? ''],
    ...turn.replies.map((reply): [TurnHit['role'], string] => ['assistant', reply]),
  ];
  const origin = turn.user?.origin ? { systemOrigin: turn.user.origin } : {};
  for (const [role, text] of sides) {
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    return { turn: turn.number, role, ...origin, ts: turn.user?.ts ?? null, snippet: snippetAround(text, index, needle.length) };
  }
  return null;
}

function turnInWindow(turn: DigestTurn, window: TimeWindow): boolean {
  if (window.since === null && window.until === null) return true;
  const ms = turn.user ? Date.parse(turn.user.ts) : NaN;
  return Number.isFinite(ms) && within(ms, window);
}

/** The main agent's turns that say the query (case-insensitive), inside the window. */
export function findTurnHits(events: readonly HistoryEvent[], query: string, window: TimeWindow): TurnHits {
  const needle = query.toLowerCase();
  const hits: TurnHit[] = [];
  let count = 0;
  for (const turn of digestTurns(events)) {
    if (!turnInWindow(turn, window)) continue;
    const hit = turnHit(turn, needle);
    if (!hit) continue;
    count += 1;
    hits.push(hit);
    if (hits.length > MAX_TURN_HITS) hits.shift();
  }
  return { count, hits };
}
