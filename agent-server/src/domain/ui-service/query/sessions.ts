import type {
  UiServiceDeps,
  SessionInfo,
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
import { effectiveBackendSessionId } from '@store/session-registry-repo.js';
import { countWaitingOn } from './waitpoints.js';
import { sessionTotalsCarry } from '@store/session-totals-repo.js';
import {
  addTotalsAcc, emptyTotalsAcc, foldExecution, toSessionTotals,
  type SessionTotalsAcc,
} from '@store/session-totals.js';
import type { HistoryEvent } from '@store/conversation-history-repo.js';
import { isDebugMode } from '@core/debug-mode.js';
import { isTeamWorker } from '@domain/sessions/team.js';

export async function handleSessionsList(
  deps: UiServiceDeps,
  params: QueryParams<'sessions.list'>,
): Promise<SessionInfo[]> {
  const { projectId, resumable, origin } = params;

  let sessions: any[];
  if (origin) {
    // Origin filter takes precedence: the workbench left rail passes origin='direct' so only
    // user conversations show (scheduled sessions live in their own view).
    sessions = await deps.sessionStore.listByOrigin(origin, projectId);
  } else if (resumable) {
    sessions = await deps.sessionStore.listResumable(projectId);
  } else if (projectId) {
    sessions = await deps.sessionStore.listByProject(projectId);
  } else {
    // list all — iterate through listByProject for each known project
    // or fall back to listing all sessions via the store
    const allProjects = deps.projectStore.list();
    const results: any[] = [];
    for (const p of allProjects) {
      const projectSessions = await deps.sessionStore.listByProject(p.id);
      results.push(...projectSessions);
    }
    sessions = results;
  }

  // Idle snapshot: the last COMPLETED interactive run's turn count AND total cost. One pass over the
  // execution registry builds SESSION ID → latest execution belonging to that session (by startedAt),
  // carrying both its numTurns and metrics.costUsd (same run). A running turn never falls back to this
  // (avoids showing the previous run's count/cost during a fresh turn). costUsd is only known at turn
  // end — there is no live in-memory cost source — so the running case has no live cost (null).
  //
  // Keyed by `session.sessionId`, NOT by channel: a subagent run (`source.trigger === 'subagent'`)
  // inherits its parent's channel while carrying no track identity (`session.sessionId === null`), and
  // a child always STARTS AFTER the parent run that spawned it. Keying by channel + max(startedAt)
  // therefore let any subagent shadow the session's own run — the session card reported that child's
  // turns and cost (e.g. `52 turns · $1.95`) instead of the session's (`300 turns · $32.51`). Keying by
  // session id drops those children (null id) for free, and also stops a recycled channel from
  // attributing an older session's run to the session now sitting on that channel.
  //
  // The SAME pass also rolls up whole-session totals (`SessionInfo.totals`) — the cumulative
  // counterpart of the last-run numbers above. The two answer different questions and neither
  // replaces the other: the last run is "what did that answer cost", the totals are "what has this
  // conversation cost". Folding rules live in @store/session-totals.js; the archive carry read
  // below supplies the runs that have already left this registry.
  const carry = await sessionTotalsCarry.read().catch(() => null);
  const totalsBySession = new Map<string, SessionTotalsAcc>();
  const lastRunBySession = new Map<string, { startedAt: string; numTurns: number; costUsd: number | null }>();
  for (const e of deps.executionRegistry.getAll()) {
    foldExecution(totalsBySession, e, carry?.carriedThrough ?? null);
    const runSessionId: string | undefined = e?.session?.sessionId ?? undefined;
    const numTurns: unknown = e?.metrics?.numTurns;
    if (!runSessionId || typeof numTurns !== 'number') continue;
    const startedAt: string = e?.runtime?.startedAt ?? '';
    const costUsd: unknown = e?.metrics?.costUsd;
    const prev = lastRunBySession.get(runSessionId);
    if (!prev || startedAt.localeCompare(prev.startedAt) >= 0) {
      lastRunBySession.set(runSessionId, { startedAt, numTurns, costUsd: typeof costUsd === 'number' ? costUsd : null });
    }
  }
  for (const [sessionId, carried] of Object.entries<SessionTotalsAcc>(carry?.sessions ?? {})) {
    const live = totalsBySession.get(sessionId);
    totalsBySession.set(sessionId, addTotalsAcc(live ?? emptyTotalsAcc(), carried));
  }

  // Compaction support depends only on the backend, not a model choice.
  const compactionByBackend = new Map<string, boolean>();
  const supportsCompaction = (session: { backend: string }): boolean => {
    const known = compactionByBackend.get(session.backend);
    if (known !== undefined) return known;
    const supported = deps.supportsSessionCompaction(session);
    compactionByBackend.set(session.backend, supported);
    return supported;
  };

  const resolveNumTurns = (
    sessionId: string | undefined,
    inTurn: boolean,
    liveNumTurns: number | null,
  ): number | null => {
    if (inTurn) return liveNumTurns;
    return sessionId ? (lastRunBySession.get(sessionId)?.numTurns ?? null) : null;
  };
  // Last run's cost: idle → this session's latest run's finalized cost; running → null
  // (no live source).
  const resolveCost = (sessionId: string | undefined, running: boolean): number | null => {
    if (running) return null;
    return sessionId ? (lastRunBySession.get(sessionId)?.costUsd ?? null) : null;
  };

  // Active waitpoints and running monitors, fetched once for the whole page (both repo reads are
  // in-memory cache hits). Counted per session by the shared ownership rule so `waitingOn` can never
  // disagree with `waitpoints.list` + `monitors.list`.
  const activeWaitpoints = (await deps.waitpointRegistry.list()).filter(wp => wp.state === 'armed' || wp.delivery.pending || wp.delivery.inFlight === true);
  const monitors = (await deps.monitorRegistry?.list()) ?? [];
  const waitingOnBySession = countWaitingOn(
    [...activeWaitpoints, ...monitors],
    sessions.map((s: any) => ({ sessionId: s.sessionId, channel: s.channel ?? null })),
  );

  // Team mode: a worker's questions and plans go to its lead, so a worker blocked on one is waiting
  // on the lead (hollow ring), not on the user (amber). Only while the lead still exists.
  const routedLeads = new Set<string>();
  for (const leadId of new Set(sessions.filter((s: any) => isTeamWorker(s)).map((s: any) => s.teamLeadId as string))) {
    if (await deps.sessionStore.getById(leadId).catch(() => null)) routedLeads.add(leadId);
  }

  const infos = sessions.map((s: any): SessionInfo => {
    // Busy snapshot: the registry's single answer for this session. Snapshot + delta — this field
    // is the queryable snapshot, the `session.status` event stream is the delta.
    const state = deps.runningExecutions.sessionState(s.sessionId);
    // Foreground turn = a live execution belonging to THIS session. Keyed off the session's id, not its
    // CHANNEL, so a session switch does not leave the old record looking busy while the NEW session
    // on that channel runs.
    const inTurn = state.executionId !== null;
    // Web bg-hold snapshot: the foreground execution is gone from the live-run registry, but a
    // background task still holds the session (running stays true per the session.status contract).
    // A live foreground turn wins — the session then renders as plain running. Metrics
    // (numTurns/costUsd) key off the foreground turn: a held session shows its last completed run.
    const bgHeld = !inTurn && state.backgroundRunning;
    const running = inTurn || bgHeld;   // identical to state.running
    // Awaiting user action: the session is blocked on a pending ask-user question or plan approval
    // (keyed by the session's channel). This is the ONLY signal that turns the rail dot amber —
    // running/background stay blue. A non-blocking ask does not stall the session, so it stays
    // blue too.
    const blockedAsk = deps.getPendingAskUser(s.channel)?.blocking === true;
    const blockedPlan = !!deps.getPendingPlan(s.channel);
    const routedToLead = isTeamWorker(s) && routedLeads.has(s.teamLeadId);
    const awaitingInput = !routedToLead && (blockedAsk || blockedPlan);
    const waitingOnLead = routedToLead ? Number(blockedAsk) + Number(blockedPlan) : 0;
    return {
      sessionId: s.sessionId,
      // Backend CLI resume target (the registry's `backendSessionId` snapshot, falling back to the
      // session record's own) — the real UUID the "Session ID" surface shows, decoupled from the
      // track sessionId above.
      backendSessionId: effectiveBackendSessionId(s),
      projectId: s.projectId,
      backend: s.backend,
      kind: s.kind,
      origin: s.origin ?? 'direct',
      scheduleId: s.scheduleId ?? null,
      boardId: s.boardId ?? null,
      teamLeadId: s.teamLeadId ?? null,
      workerName: s.workerName ?? null,
      workerBrief: s.workerBrief ?? null,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      resumable: s.kind !== 'scheduled',
      label: s.label ?? null,
      starred: s.starred ?? false,
      labelRenamed: s.labelRenamed ?? false,
      selection: s.selection ?? null,
      // The environment half of the same question: which agent template the session runs as.
      agentName: s.agentName ?? null,
      clean: s.clean === true,
      workspaceDir: s.workspaceDir ?? null,
      ...(s.clean === true ? { allowedPaths: s.allowedPaths ?? [] } : {}),
      contextUsage: s.contextUsage ?? null,
      todos: deps.getSessionTodos(s.sessionId) ?? null,
      contextCompactionSupported: supportsCompaction({ backend: s.backend }),
      running,
      backgroundRunning: bgHeld,
      awaitingInput,
      waitingOn: waitingOnBySession.get(s.sessionId) ?? 0,
      waitingOnLead,
      numTurns: resolveNumTurns(s.sessionId, inTurn, state.numTurns),
      costUsd: resolveCost(s.sessionId, inTurn),
      // Cumulative over every finished run this session has had (plus its Agent-tool children's
      // spend). Unaffected by `running`: an in-flight turn is simply not in it yet.
      totals: toSessionTotals(totalsBySession.get(s.sessionId)),
      // Unread = activity (lastUsedAt, bumped at turn end) after the user's last view
      // (sessions.markRead → lastReadAt). Legacy DIRECT records without lastReadAt → read
      // (no unread flood on first deploy). SCHEDULED runs invert the default: a run the user
      // never opened IS the unread state (27c result → blue dot until opened).
      // Workers never contribute unread state, even with team mode off.
      unread: !s.teamLeadId && (s.origin === 'scheduled'
        ? (!s.lastReadAt || s.lastUsedAt > s.lastReadAt)
        : (!!s.lastReadAt && s.lastUsedAt > s.lastReadAt)),
      lastReadAt: s.lastReadAt ?? null,
    };
  });

  // Title label-less sessions from their first user message so the left rail shows the conversation's
  // opening text instead of the opaque `cortex-XXXX` name. Read-only + bounded (only for sessions
  // with no persisted label, capped) so a large unscoped list stays cheap; new sessions already get a
  // persisted label at their first turn (agent-runner.ensureSessionLabel).
  const LABEL_DERIVE_CAP = 80;
  let derived = 0;
  for (const info of infos) {
    if (derived >= LABEL_DERIVE_CAP) break;
    if (info.label && info.label.trim()) continue;
    derived++;
    const first = await deps.conversationHistory.getFirstUserText(info.sessionId).catch(() => null);
    if (first) info.label = first.length > 60 ? first.slice(0, 60) : first;
  }

  return infos;
}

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
