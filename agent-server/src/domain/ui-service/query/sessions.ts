import type {
  UiServiceDeps,
  SessionTranscript,
  SessionSubagentTranscript,
  TranscriptTurn,
  TranscriptMessage,
  TranscriptDelta,
  TranscriptDeltaRow,
  TranscriptPage,
  TranscriptDebugDetails,
  SessionsPendingInteraction,
  SessionCacheHeat,
  QueryParams,
} from '../types.js';
import type { HistoryEvent } from '@store/conversation-history-repo.js';
import { isDebugMode } from '@core/debug-mode.js';

// ── sessions.transcript (S4 chat) ─────────────────────────────────
// Wrap the backend-independent conversation history and group its already-turn-tagged event
// stream into turns. An absent/empty history is not an error — it maps to zero turns.

/** Pending interactions older than this derive to expired at read time (matches the
 *  hook-bridge / ask-user 30-minute TTLs). A non-blocking ask never expires: nobody waits on it,
 *  so it stays answerable even after a restart dropped its live entry. */
const INTERACTION_TTL_MS = 30 * 60 * 1000;

/** Names one user turn's adapter prompt for `sessions.debugDetails`. */
const PROMPT_REF_PREFIX = 'prompt:';

function promptRefTurn(ref: string): number | null {
  const digits = ref.slice(PROMPT_REF_PREFIX.length);
  const turn = Number(digits);
  return /^\d+$/.test(digits) && Number.isSafeInteger(turn) ? turn : null;
}

function toolDebugRef(debug: NonNullable<HistoryEvent['debug']>): TranscriptMessage['debug'] {
  // Stamped by the fold from the row's own serialized size; the query trusts it rather than
  // re-weighing the parsed input once per tool row per request.
  const warned = debug.overCharacterThreshold === true;
  if (!debug.toolRef && !warned) return undefined;
  return {
    ...(debug.toolRef ? { toolRef: debug.toolRef } : {}),
    ...(warned ? { overCharacterThreshold: true } : {}),
  };
}

/** Rows carry references only; the payload behind one is fetched with `sessions.debugDetails`. */
function transcriptDebugDetails(ev: HistoryEvent): TranscriptMessage['debug'] {
  if (!isDebugMode() || ev.debug === undefined) return undefined;
  if (ev.type === 'user') return { promptRef: `${PROMPT_REF_PREFIX}${ev.turnIndex}` };
  return ev.type === 'tool' ? toolDebugRef(ev.debug) : undefined;
}

/** Legacy-compatible subtype derived from kind+status (old clients render InteractionRow off it). */
function interactionSubtype(kind: string, status: string): string {
  if (kind === 'plan-approval') return status === 'approved' ? 'plan-approved' : status === 'rejected' ? 'plan-rejected' : `plan-${status}`;
  return status === 'answered' ? 'ask-user-answered' : `ask-user-${status}`;
}

async function pendingUserSnapshot(
  deps: UiServiceDeps,
  sessionId: string,
): Promise<NonNullable<SessionTranscript['pendingUserMessages']>> {
  const records = await deps.pendingInjections.listBySession(sessionId);
  return records.map((record) => ({
    id: record.id,
    text: record.text,
    ts: record.createdAt,
    ...(record.attachments ? { attachments: record.attachments } : {}),
    ...(record.systemOrigin ? { systemOrigin: record.systemOrigin } : {}),
    ...(record.unsentAt ? { unsent: true } : {}),
  }));
}

type EventWithElapsed = HistoryEvent & { elapsedMs?: number | null };

function eventElapsedMs(event: EventWithElapsed, previousMs: number | null): number | null {
  if (event.elapsedMs !== undefined) return event.elapsedMs;
  const currentMs = Date.parse(event.ts);
  return previousMs !== null && Number.isFinite(currentMs) ? currentMs - previousMs : null;
}

function nextPreviousMs(event: EventWithElapsed): number | null {
  const currentMs = Date.parse(event.ts);
  return Number.isFinite(currentMs) ? currentMs : null;
}

function interactionParts(deps: UiServiceDeps, event: EventWithElapsed) {
  if (event.type !== 'interaction' || !event.id) return { interaction: undefined, subtype: event.subtype };
  const currentMs = Date.parse(event.ts);
  const live = deps.isInteractionPending(event.id);
  const age = Number.isFinite(currentMs) ? Date.now() - currentMs : Infinity;
  const expires = event.payload?.blocking !== false;
  const status = event.status === 'pending' && expires && (!live || age > INTERACTION_TTL_MS)
    ? 'expired'
    : (event.status ?? 'pending');
  return {
    interaction: {
      id: event.id,
      kind: (event.kind ?? 'ask-user') as NonNullable<TranscriptMessage['interaction']>['kind'],
      status: status as NonNullable<TranscriptMessage['interaction']>['status'],
      payload: event.payload ?? {},
      ...(event.result !== undefined ? { result: event.result } : {}),
      ...(event.resolvedVia !== undefined ? { resolvedVia: event.resolvedVia } : {}),
    },
    subtype: interactionSubtype(event.kind ?? 'ask-user', status),
  };
}

function messageFromEvent(
  deps: UiServiceDeps,
  event: EventWithElapsed,
  elapsedMs: number | null,
): TranscriptMessage {
  const { interaction, subtype } = interactionParts(deps, event);
  const debug = transcriptDebugDetails(event);
  return {
    type: event.type as TranscriptMessage['type'],
    text: event.type === 'tool' ? null : (event.text ?? ''),
    toolName: event.type === 'tool' ? (event.toolName ?? '') : null,
    toolInput: event.type === 'tool' ? (event.toolInput ?? '') : null,
    ...(event.type === 'tool' && event.toolDevice ? { toolDevice: event.toolDevice } : {}),
    ...(event.type === 'tool' && event.toolDescription ? { toolDescription: event.toolDescription } : {}),
    ...(event.type === 'tool' && event.teamAction ? { teamAction: event.teamAction } : {}),
    ...(event.type === 'tool' && event.boardAction ? { boardAction: event.boardAction } : {}),
    ...(event.type === 'worker-progress' && event.worker ? { worker: event.worker } : {}),
    ...(event.type === 'thinking' && event.blockId ? { blockId: event.blockId } : {}),
    ts: event.ts,
    elapsedMs,
    // Tool rows carry the images the call returned (see `appendToolImages`).
    ...((event.type === 'user' || event.type === 'assistant' || event.type === 'tool') && event.attachments !== undefined ? { attachments: event.attachments } : {}),
    ...(event.type === 'user' && event.systemOrigin !== undefined ? { systemOrigin: event.systemOrigin } : {}),
    ...(event.type === 'assistant' && event.decisions !== undefined ? { decisions: event.decisions } : {}),
    ...(event.type === 'assistant' && event.noticeLevel !== undefined ? { noticeLevel: event.noticeLevel } : {}),
    ...(event.type === 'assistant' && event.noticeAction !== undefined ? { noticeAction: event.noticeAction } : {}),
    ...(event.type === 'user' && event.edited !== undefined ? { edited: event.edited } : {}),
    ...(debug !== undefined ? { debug } : {}),
    ...(event.type === 'interaction' && subtype ? { subtype } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
    ...(event.subagentId !== undefined ? { subagentId: event.subagentId } : {}),
    ...(event.subagentSpawns !== undefined ? { subagentSpawns: event.subagentSpawns } : {}),
    ...(event.subagentType !== undefined ? { subagentType: event.subagentType } : {}),
    ...(event.subagentDescription !== undefined ? { subagentDescription: event.subagentDescription } : {}),
    ...(event.subagentModel !== undefined ? { subagentModel: event.subagentModel } : {}),
    ...(event.subagentClean !== undefined ? { subagentClean: event.subagentClean } : {}),
  };
}

function transcriptTurns(deps: UiServiceDeps, events: EventWithElapsed[]): TranscriptTurn[] {
  const byTurn = new Map<number, TranscriptTurn>();
  const order: number[] = [];
  let previousMs: number | null = null;
  for (const event of events) {
    const turn = byTurn.get(event.turnIndex) ?? { turnIndex: event.turnIndex, messages: [] };
    if (!byTurn.has(event.turnIndex)) {
      byTurn.set(event.turnIndex, turn);
      order.push(event.turnIndex);
    }
    turn.messages.push(messageFromEvent(deps, event, eventElapsedMs(event, previousMs)));
    previousMs = nextPreviousMs(event);
  }
  return order.map((index) => byTurn.get(index)!);
}

function transcriptMessages(deps: UiServiceDeps, events: EventWithElapsed[]): TranscriptMessage[] {
  let previousMs: number | null = null;
  return events.map((event) => {
    const message = messageFromEvent(deps, event, eventElapsedMs(event, previousMs));
    previousMs = nextPreviousMs(event);
    return message;
  });
}

function pendingMessages(
  snapshot: NonNullable<SessionTranscript['pendingUserMessages']>,
  committedSourceIds: string[] | undefined,
) {
  const committed = new Set(committedSourceIds ?? []);
  return snapshot.filter((message) => !committed.has(message.id));
}

/** A row whose rendered form depends on wall-clock time or live server state rather than on the
 *  stored history, so its revision cannot say whether it changed. Always re-sent in a delta. */
function isVolatileRow(event: EventWithElapsed): boolean {
  // Only a PENDING interaction is derived: its card can expire on the clock or flip when the
  // server stops holding the question open. Once resolved the row renders from stored fields.
  return event.type === 'interaction' && !!event.id && (event.status ?? 'pending') === 'pending';
}

/**
 * Rows added or changed since `sinceRev`. Walks the whole event stream — `elapsedMs` is a
 * difference against the PREVIOUS row, so the running timestamp has to be carried across rows that
 * are not being sent — but only builds a DTO for the rows it emits, which is the part that costs.
 */
function transcriptDeltaRows(
  deps: UiServiceDeps,
  events: EventWithElapsed[],
  revs: readonly number[],
  sinceRev: number,
): TranscriptDeltaRow[] {
  const changed: TranscriptDeltaRow[] = [];
  let previousMs: number | null = null;
  events.forEach((event, index) => {
    const elapsed = eventElapsedMs(event, previousMs);
    previousMs = nextPreviousMs(event);
    if ((revs[index] ?? 0) <= sinceRev && !isVolatileRow(event)) return;
    changed.push({ index, turnIndex: event.turnIndex, message: messageFromEvent(deps, event, elapsed) });
  });
  return changed;
}

/** `<epoch>:<revision>`; a differing epoch means the session was rewritten and the cursor is void. */
function parseCursor(cursor: string | undefined): { epoch: string; revision: number } | null {
  if (!cursor) return null;
  const at = cursor.lastIndexOf(':');
  if (at <= 0) return null;
  const revision = Number(cursor.slice(at + 1));
  return Number.isSafeInteger(revision) && revision >= 0 ? { epoch: cursor.slice(0, at), revision } : null;
}

function transcriptDelta(
  deps: UiServiceDeps,
  events: EventWithElapsed[],
  revs: readonly number[] | undefined,
  since: string | undefined,
  cursor: string,
): TranscriptDelta | null {
  const from = parseCursor(since);
  const now = parseCursor(cursor);
  if (!from || !now || !revs || from.epoch !== now.epoch || from.revision > now.revision) return null;
  return { changed: transcriptDeltaRows(deps, events, revs, from.revision), total: events.length };
}

function sessionTranscript(
  deps: UiServiceDeps,
  sessionId: string,
  events: EventWithElapsed[],
  pendingUserMessages: NonNullable<SessionTranscript['pendingUserMessages']>,
  subagentSummaries?: SessionTranscript['subagentSummaries'],
): SessionTranscript {
  return {
    sessionId,
    turns: transcriptTurns(deps, events),
    pendingUserMessages,
    ...(subagentSummaries !== undefined ? { subagentSummaries } : {}),
  };
}

async function fullTranscript(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.transcript'>,
  pendingSnapshot: NonNullable<SessionTranscript['pendingUserMessages']>,
): Promise<SessionTranscript> {
  const history = await deps.conversationHistory.getHistory(params.sessionId, { includeToolDebug: false });
  return sessionTranscript(
    deps,
    params.sessionId,
    history?.events ?? [],
    pendingMessages(pendingSnapshot, history?.committedSourceIds),
  );
}

/** Never mutate resident history: lifecycle changes can arrive without a new history cursor.
 *  Persisted ends outrank runtime; absence from the registry is not evidence of completion. */
function authoritativeSubagentSummaries(
  deps: UiServiceDeps,
  sessionId: string,
  summaries: NonNullable<SessionTranscript['subagentSummaries']>,
): NonNullable<SessionTranscript['subagentSummaries']> {
  const statuses = deps.getSubagentChildStatuses(sessionId);
  return summaries.map(summary => {
    if (summary.status && summary.status !== 'running') return { ...summary };
    const status = statuses.get(summary.id);
    return status ? { ...summary, status, structurallyOpen: status === 'running' } : { ...summary };
  });
}

/** First row of the turn row `index` belongs to. */
function turnStartOf(events: readonly EventWithElapsed[], index: number): number {
  let start = index;
  while (start > 0 && events[start - 1].turnIndex === events[index].turnIndex) start -= 1;
  return start;
}

/** Whole turns ending at `end`, reaching back until at least `rows` rows are in. A single turn
 *  larger than that is sent whole. */
function pageStart(events: readonly EventWithElapsed[], end: number, rows: number): number {
  let start = end;
  while (start > 0 && end - start < rows) start = turnStartOf(events, start - 1);
  return start;
}

/** The slice a paged request asks for; null when it asked for the whole transcript. */
function pageBounds(
  events: readonly EventWithElapsed[],
  params: QueryParams<'sessions.transcript'>,
): { start: number; end: number } | null {
  if (params.beforeRow !== undefined) {
    const end = Math.min(params.beforeRow, events.length);
    return { start: pageStart(events, end, params.pageRows ?? 1), end };
  }
  if (params.tailRows === undefined) return null;
  return { start: pageStart(events, events.length, params.tailRows), end: events.length };
}

async function compactTranscript(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.transcript'>,
  pendingSnapshot: NonNullable<SessionTranscript['pendingUserMessages']>,
): Promise<SessionTranscript> {
  const { value: history, cursor } = await deps.conversationHistory.getCompactHistoryAt(params.sessionId);
  const events = history?.events ?? [];
  const pendingUserMessages = pendingMessages(pendingSnapshot, history?.committedSourceIds);
  const subagentSummaries = authoritativeSubagentSummaries(deps, params.sessionId, history?.subagentSummaries ?? []);
  // Pending messages and subagent summaries are per-session, not per-row, and small: they ride
  // every response whole, so a delta only ever has to describe transcript ROWS.
  const delta = transcriptDelta(deps, events, history?.eventRevs, params.since, cursor);
  // Built only when it is going to be sent — assembling every row's DTO is the server-side cost a
  // delta exists to avoid, so the whole-transcript path must not run underneath it.
  if (delta) return { sessionId: params.sessionId, turns: [], pendingUserMessages, subagentSummaries, cursor, delta };
  // A page is cut from the same resident stream; `elapsedMs` was already measured across all of it.
  const bounds = pageBounds(events, params);
  const rows = bounds ? events.slice(bounds.start, bounds.end) : events;
  const base = sessionTranscript(deps, params.sessionId, rows, pendingUserMessages, subagentSummaries);
  const page: TranscriptPage | undefined = bounds ? { startRow: bounds.start, hasMore: bounds.start > 0 } : undefined;
  return { ...base, cursor, ...(page ? { page } : {}) };
}

export async function handleSessionsTranscript(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.transcript'>,
): Promise<SessionTranscript> {
  const pendingSnapshot = await pendingUserSnapshot(deps, params.sessionId);
  return params.compactSubagents
    ? compactTranscript(deps, params, pendingSnapshot)
    : fullTranscript(deps, params, pendingSnapshot);
}

export async function handleSessionsSubagentTranscript(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.subagentTranscript'>,
): Promise<SessionSubagentTranscript> {
  const history = await deps.conversationHistory.getSubagentHistory(params.sessionId, params.subagentId);
  return {
    sessionId: params.sessionId,
    subagentId: params.subagentId,
    messages: transcriptMessages(deps, history.events),
  };
}

export async function handleSessionsDebugDetails(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.debugDetails'>,
): Promise<TranscriptDebugDetails | null> {
  if (!isDebugMode()) return null;
  if (params.ref.startsWith(PROMPT_REF_PREFIX)) {
    const turn = promptRefTurn(params.ref);
    return turn === null ? null : await deps.conversationHistory.getPromptDebugDetails(params.sessionId, turn);
  }
  // The store stamps `overCharacterThreshold` while it reads the rows, so there is nothing left
  // to derive here.
  return await deps.conversationHistory.getToolDebugDetails(params.sessionId, params.ref);
}

// ── sessions.pendingInteraction ───────────────────────────────────
// Returns the current pending ask-user or plan approval for a session, if any.
// Reads from the server's in-memory Maps (same lifetime as the blocked MCP tool).
export async function handleSessionsPendingInteraction(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.pendingInteraction'>,
): Promise<SessionsPendingInteraction> {
  const channel = `web:${params.sessionId}`;
  return {
    askUser: deps.getPendingAskUser(channel),
    plan: deps.getPendingPlan(channel),
  };
}

// ── sessions.cacheHeat ────────────────────────────────────────────
export async function handleSessionsCacheHeat(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.cacheHeat'>,
): Promise<SessionCacheHeat | null> {
  const session = await deps.sessionStore.getById(params.sessionId);
  return session ? deps.getCacheHeat(session) : null;
}
