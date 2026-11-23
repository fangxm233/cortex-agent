import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryFilters } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useLiveConnection, useLiveEvents } from '@/features/live/LiveEventsProvider';
import { SESSION_LIVE_EVENTS } from '@/features/live/live-events';
import type { SessionContextUsage, SessionTranscript, TodoSnapshot } from '@cortex-agent/ui-contract';
import type { LiveSessionMessage, PendingUserMessage, AssistantPreviewState } from '@/features/session/transcript/transcript-vm';
import {
  resolveRunning, resolveBackgroundRunning, initialAssistantPreviewState,
  applyAssistantPreviewDelta, finalizeAssistantPreview,
  applyDelivered, markPendingUnsent, reconcilePendingUserMessages, withdrawPending,
} from '@/features/session/transcript/transcript-vm';
import { contextUsageFromLivePayload, resolveContextUsage } from '@/features/session/composer/context-usage';
import { resolveTodos, todoSnapshotFromLivePayload } from '@/features/session/rail/todo-vm';
import { useAssistantDeltaStream } from './useAssistantDeltaStream';
import { activeSubagentTranscriptIds } from '@/features/session/transcript/SubagentTranscriptDetail';

// Live `session.message` feed for the center chat (S4 chat, task aba0). Listens on the SHARED live
// stream (`features/live/LiveEventsProvider`) scoped to `sessionId` — the scope filter reproduces the
// server's per-session post-filter client-side, so events for other sessions are dropped exactly as
// before — and accumulates each event into a bounded live-tail buffer so the assistant output streams
// into the transcript immediately, then invalidates the authoritative `sessions.transcript` query so
// the finalized history reconciles (buildTranscriptRows de-dups the tail against it). All buffer/row
// logic lives in the pure transcript-vm (unit-tested); this is the thin React glue.
//
// Running state is snapshot + delta (fix: running was lost on session switch / reload / reconnect):
//   snapshot — the caller passes SessionInfo.running from sessions.list (authoritative at query time);
//   delta    — the `session.status` event (agent-runner turn start/finally) overrides once received.
// Precedence lives in the pure `resolveRunning` (transcript-vm, unit-tested).
//
// Each event arrives as a UiEvent wrapper { type:'session.message', ts, payload:{ sessionId, channel,
// role, text, toolName?, toolInput? } } (subscribe.ts wraps the bus event under `payload`).
//
// A message sent while a turn is already running is written into that turn's backend stdin, which
// only QUEUES it there — the model reads it at the next agent-loop boundary, seconds later or after
// the current turn's result. Its `session.message` therefore arrives marked `pending` and is kept in
// `pendingUser`, OUT of the ordered tail: nothing the agent is emitting was produced with it. The
// `session.message.delivered` event is the moment it was read; it moves the message into the tail
// under the ts it was recorded with, which is also what a transcript refetch returns, so the two
// dedupe as one row. The transcript also carries the server's durable active-pending snapshot, so a
// reload/device switch rehydrates missed pending events and a missed delivery converges on refetch.

const TAIL_CAP = 60; // bound the main-agent live buffer; older events reconcile via transcript
const COMPACT_CHILD_TAIL_CAP = 20; // temporary child fallback while lazy detail refetches
const STREAM_IDLE_MS = 2500; // treat the session as streaming until this quiet gap after the last event

function appendLiveTail(
  previous: LiveSessionMessage[],
  message: LiveSessionMessage,
  compactAuthority: boolean,
): LiveSessionMessage[] {
  const next = [...previous, message];
  if (!compactAuthority) return next.length > TAIL_CAP ? next.slice(-TAIL_CAP) : next;
  const main = next.filter((item) => !item.subagentId).slice(-TAIL_CAP);
  const child = next.filter((item) => !!item.subagentId).slice(-COMPACT_CHILD_TAIL_CAP);
  const retained = new Set([...main, ...child]);
  return next.filter((item) => retained.has(item));
}

export interface SessionLiveState {
  liveTail: LiveSessionMessage[];
  /** Read the latest message authority synchronously, before queued React state renders. */
  getMessageSnapshot: () => Pick<SessionLiveState, 'liveTail' | 'pendingUser'>;
  streaming: boolean;
  /** The session's REAL running state: the live `session.status` event once received, else the
   *  sessions.list snapshot (`snapshotRunning`), else the message-stream heuristic. This is what
   *  the chat's running/idle indicator should use. */
  running: boolean;
  /** True while the foreground turn has ended but a background task (run_in_background Bash /
   *  background subagent) is still running and may spontaneously re-invoke the model — the
   *  `session.status` `backgroundRunning` flag (web bg-hold). `running` stays true throughout, so
   *  the indicator lets the composer show a distinct "background" state instead of a plain turn.
   *  Snapshot + delta (fix: the state was delta-only and lost on session switch / reload / app
   *  restart): the live event wins once received; before that the caller-passed
   *  `SessionInfo.backgroundRunning` snapshot governs. */
  backgroundRunning: boolean;
  /** The live agent-turn count from the `session.turn` delta (null until the first event for this
   *  session). The caller resolves it against the `SessionInfo.numTurns` snapshot via `resolveTurns`. */
  liveTurns: number | null;
  /** Latest context snapshot: live event when present, else the sessions.list snapshot. */
  contextUsage: SessionContextUsage | null;
  /** Latest task list: live event when present, else the sessions.list snapshot. Null until the
   *  agent writes one — surfaces render nothing rather than an empty list. */
  todos: TodoSnapshot | null;
  /** Text accumulated for the assistant block being written right now, or null when nothing is
   *  streaming. Pass it to `buildTranscriptRows` as `streamingText`. Always null unless the caller
   *  opted into deltas — every other surface renders complete messages exactly as before. */
  streamingText: string | null;
  /** Independent thinking preview, retired only by its own complete block. */
  thinkingText: string | null;
  /** Messages sent into a turn already running and written to its backend, which the model has not
   *  read yet. Kept OUT of `liveTail` on purpose: they are not in conversation history and nothing
   *  the agent is currently emitting was produced with them, so a surface that shows them must pin
   *  them below its live rows (`buildTranscriptRows` `pendingUser`). Each moves into `liveTail`
   *  under its committed ts the moment the backend reads it. */
  pendingUser: PendingUserMessage[];
}

export interface SessionLiveSyncOptions {
  /**
   * Render assistant text as it is generated, by opening a session-scoped `session.message.delta`
   * subscription (see useAssistantDeltaStream). Opt-in per surface: it costs one SSE connection, so
   * only a chat that actually shows a live preview should ask for it — not background readers, of
   * which several can be mounted at once.
   */
  deltas?: boolean;
  /**
   * The authoritative transcript this surface is rendering. Its pending snapshot rehydrates rows
   * after reload/device switch and clears them after a delivery event was missed.
   */
  transcript?: SessionTranscript | null;
  /** Persisted sessions.list context snapshot, restored before the next live event. */
  contextUsage?: SessionContextUsage | null;
  /** sessions.list task-list snapshot, restored before the next live event. */
  todos?: TodoSnapshot | null;
}

async function invalidateTranscriptQueryWithRecovery(
  queryClient: ReturnType<typeof useQueryClient>,
  filter: QueryFilters,
): Promise<void> {
  const initialFetch = queryClient.getQueryCache().findAll(filter).some(({ state }) =>
    state.status === 'pending' && state.fetchStatus === 'fetching');
  await queryClient.invalidateQueries(filter);
  // Query deduplicates invalidation against an in-flight FIRST fetch (no cached data).
  // That older response clears isInvalidated on success, swallowing the event. Follow it
  // once with an authoritative read; concurrent hints share that read, and unmounted
  // transcripts/closed details remain inactive. Never combine query rows with live fallback.
  if (initialFetch) await queryClient.invalidateQueries(filter, { cancelRefetch: false });
}

function invalidateTranscriptQuery(
  queryClient: ReturnType<typeof useQueryClient>,
  trpc: ReturnType<typeof useTRPC>,
  sessionId: string,
): void {
  void invalidateTranscriptQueryWithRecovery(queryClient, trpc.sessions.transcript.queryFilter({ sessionId }));
}

export function invalidateActiveSubagentTranscriptQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  trpc: ReturnType<typeof useTRPC>,
  sessionId: string,
): void {
  for (const subagentId of activeSubagentTranscriptIds(sessionId)) {
    void invalidateTranscriptQueryWithRecovery(queryClient, trpc.sessions.subagentTranscript.queryFilter({ sessionId, subagentId }));
  }
}

export function useSessionMessageLiveSync(
  sessionId: string,
  snapshotRunning?: boolean,
  snapshotBackgroundRunning?: boolean,
  options: SessionLiveSyncOptions = {},
): SessionLiveState {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [liveTail, setLiveTailState] = useState<LiveSessionMessage[]>([]);
  const liveTailRef = useRef<LiveSessionMessage[]>([]);
  const setLiveTail = useCallback((update: LiveSessionMessage[] | ((current: LiveSessionMessage[]) => LiveSessionMessage[])): void => {
    const next = typeof update === 'function' ? update(liveTailRef.current) : update;
    liveTailRef.current = next;
    setLiveTailState(next);
  }, []);
  const [streaming, setStreaming] = useState(false);
  // Delta from the backend `session.status` event (real turn lifecycle). Null until the first status
  // event arrives for this session — until then the snapshot (then the stream heuristic) governs.
  const [statusRunning, setStatusRunning] = useState<boolean | null>(null);
  // Background-task flag from the `session.status` delta (web bg-hold). Null until the first status
  // event for this session (reset on switch) — before that the sessions.list snapshot governs.
  const [statusBackground, setStatusBackground] = useState<boolean | null>(null);
  // Live agent-turn count from the `session.turn` delta. Null until the first event for this session.
  const [liveTurns, setLiveTurns] = useState<number | null>(null);
  const [liveContextUsage, setLiveContextUsage] = useState<SessionContextUsage | null>(null);
  const [liveTodos, setLiveTodos] = useState<{ sessionId: string; snapshot: TodoSnapshot } | null>(null);
  // The assistant block being previewed plus finalized block ids. The latter span the shared
  // message stream and scoped delta stream, preventing a late delta from reopening a settled row.
  const [assistantPreview, setAssistantPreview] = useState<AssistantPreviewState>(initialAssistantPreviewState);
  const [thinkingPreview, setThinkingPreview] = useState<AssistantPreviewState>(initialAssistantPreviewState);
  // Messages written into the running turn's backend that the model has not read yet. Deliberately
  // a separate list, not part of the ordered tail — see SessionLiveState.pendingUser.
  const [pendingUser, setPendingUser] = useState<PendingUserMessage[]>([]);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Mirrors `pendingUser` synchronously. Committing a message has to read the current list AND
  // append to the tail in one go; doing that from inside a state updater would double-append the
  // moment React invoked it twice, so the list is read from here and written through `setPending`.
  const pendingRef = useRef<PendingUserMessage[]>([]);
  // A delivery SSE can overtake an older transcript HTTP response that still contains the active
  // record. Keep stable-id tombstones until a newer snapshot omits them, so that stale response
  // cannot resurrect an already-committed pending row.
  const deliveredPendingIdsRef = useRef(new Set<string>());
  const setPending = useCallback((next: PendingUserMessage[]): void => {
    pendingRef.current = next;
    setPendingUser(next);
  }, []);
  const getMessageSnapshot = useCallback(() => ({
    liveTail: liveTailRef.current,
    pendingUser: pendingRef.current,
  }), []);

  // Session switch resets every delta; the snapshot then governs until the first event lands.
  useEffect(() => {
    setLiveTail([]);
    setStreaming(false);
    setStatusRunning(null);
    setStatusBackground(null);
    setLiveTurns(null);
    setLiveContextUsage(null);
    setLiveTodos(null);
    setAssistantPreview(initialAssistantPreviewState());
    setThinkingPreview(initialAssistantPreviewState());
    deliveredPendingIdsRef.current.clear();
    setPending([]);
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, [sessionId, setLiveTail, setPending]);

  // Self-heal: the live stream is lossy by design, so a delivered event can be dropped. Any pending
  // message the authoritative transcript already holds was read and recorded — stop dimming it.
  // `reconcilePendingUserMessages` returns the same array when nothing matched, so this cannot loop.
  const transcript = options.transcript;
  useEffect(() => {
    if (!transcript || transcript.sessionId !== sessionId) return;
    if (transcript.pendingUserMessages !== undefined) {
      const activeIds = new Set(transcript.pendingUserMessages.map((message) => message.id));
      for (const id of deliveredPendingIdsRef.current) {
        if (!activeIds.has(id)) deliveredPendingIdsRef.current.delete(id);
      }
    }
    const next = reconcilePendingUserMessages(
      pendingRef.current,
      transcript,
      deliveredPendingIdsRef.current,
    );
    if (next !== pendingRef.current) setPending(next);
  }, [sessionId, transcript, setPending]);

  // A reconnect can lose both the complete thought and idle event; history still seals the block.
  useEffect(() => {
    if (!transcript || transcript.sessionId !== sessionId) return;
    const finished = new Set(transcript.turns.flatMap(turn => turn.messages
      .filter(message => message.type === 'thinking').map(message => message.blockId)));
    setThinkingPreview(previous => {
      const blockId = previous.active?.blockId;
      return blockId && finished.has(blockId) ? finalizeAssistantPreview(previous, blockId) : previous;
    });
  }, [sessionId, transcript]);

  // Token-level preview. Accumulate only — the transcript query is NOT invalidated per delta (a
  // reply produces dozens of these, and none of them changes persisted history).
  useAssistantDeltaStream(sessionId, !!options.deltas, (ev) => {
    const setPreview = ev.kind === 'thinking' ? setThinkingPreview : setAssistantPreview;
    setPreview((prev) => applyAssistantPreviewDelta(prev, ev));
  });

  // Reconnect recovery: after a stream drop (sleep, network blip) events are lost for good — when the
  // shared stream reconnects, refetch the authoritative snapshot + transcript. `reconnectEpoch` only
  // changes on a REAL reconnect (not the first connect), which is what the old per-hook
  // `wasConnected` latch expressed.
  const { reconnectEpoch } = useLiveConnection();
  useEffect(() => {
    if (reconnectEpoch === 0 || !sessionId) return;
    setStatusRunning(null);
    setStatusBackground(null);
    setLiveTurns(null);
    setLiveContextUsage(null);
    setLiveTodos(null);
    queryClient.invalidateQueries(trpc.sessions.list.queryFilter());
    invalidateTranscriptQuery(queryClient, trpc, sessionId);
    invalidateActiveSubagentTranscriptQueries(queryClient, trpc, sessionId);
  }, [reconnectEpoch, sessionId, queryClient, trpc]);

  useLiveEvents(
    SESSION_LIVE_EVENTS,
    (raw) => {
      if (!sessionId) return;
      // Delta running signal — real turn start/end from the agent-runner.
      if (raw.type === 'session.status') {
        const s = raw.payload as { running?: boolean; backgroundRunning?: boolean } | undefined;
        const r = !!s?.running;
        setStatusRunning(r);
        // Background-task hold: running stays true but the foreground turn is done and a
        // background task may still stream a continuation. Cleared whenever running:false lands.
        setStatusBackground(r && !!s?.backgroundRunning);
        if (r) {
          // A fresh turn starts its own turn count — drop the previous run's live value so the
          // composer doesn't flash the last count before this run's first progress event lands.
          setLiveTurns(null);
        } else {
          // Turn ended — collapse the heuristic immediately so idle is instant, not a 2.5s tail.
          setStreaming(false);
          // …and seal any preview the turn left behind. Keep its block id tombstoned: status and
          // delta use different SSE connections, so an already-in-flight late delta may arrive next.
          setAssistantPreview((prev) => finalizeAssistantPreview(prev, undefined));
          setThinkingPreview((prev) => finalizeAssistantPreview(prev, undefined));
          if (idleTimer.current) clearTimeout(idleTimer.current);
        }
        // Keep the sessions.list snapshot (running dots, labels, ordering) in sync on BOTH
        // edges so the left rail reflects the turn without waiting for a focus refetch.
        queryClient.invalidateQueries(trpc.sessions.list.queryFilter());
        // Child lifecycle can change only in the runtime registry, with no transcript row.
        // Refetch its authority; parent running/idle must never stand in for child status.
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        // Same reasoning for the waitpoint rail: a waitpoint or monitor starts mid-turn and emits no event
        // of its own, so the turn edge is the first moment we can know it exists. Without this the
        // rail stays invisible until something else happens to refetch.
        queryClient.invalidateQueries(trpc.waitpoints.list.queryFilter());
        queryClient.invalidateQueries(trpc.monitors.list.queryFilter());
        return;
      }
      if (raw.type === 'session.todos') {
        // Replace-all: the newest snapshot is complete, so a missed event costs nothing and there
        // is no merge to get wrong.
        const snapshot = todoSnapshotFromLivePayload(raw.payload);
        if (snapshot) setLiveTodos({ sessionId, snapshot });
        return;
      }
      if (raw.type === 'session.context-usage') {
        const usage = contextUsageFromLivePayload(raw.payload);
        if (usage) setLiveContextUsage(usage);
        return;
      }
      if (raw.type === 'session.context-compacted') {
        const payload = raw.payload as { contextUsage?: unknown } | undefined;
        const usage = payload?.contextUsage === null
          ? null
          : contextUsageFromLivePayload(payload?.contextUsage);
        setLiveContextUsage(usage);
        queryClient.invalidateQueries(trpc.sessions.list.queryFilter());
        return;
      }
      // Message edit + rewind (sessions.rewind, possibly from ANOTHER client): the transcript
      // changed SHAPE — the buffered live tail may hold now-superseded messages, so drop it
      // entirely and refetch the authoritative transcript.
      if (raw.type === 'session.rewound') {
        setLiveTail([]);
        setAssistantPreview((prev) => finalizeAssistantPreview(prev, undefined));
        setThinkingPreview((prev) => finalizeAssistantPreview(prev, undefined));
        setPending([]);
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        queryClient.invalidateQueries(trpc.sessions.list.queryFilter());
        invalidateActiveSubagentTranscriptQueries(queryClient, trpc, sessionId);
        return;
      }
      // Full prompt/tool results never ride SSE. These content-free hints fire only after the DEBUG
      // sidecar or a call's returned images are durable; the authoritative query then carries them.
      if (raw.type === 'session.debug.updated' || raw.type === 'session.tool-images') {
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        invalidateActiveSubagentTranscriptQueries(queryClient, trpc, sessionId);
        return;
      }
      // Interaction entity state change (created / answered / approved / expired / …):
      // events are hints, queries are truth — refetch the transcript; every connected
      // client converges on the entity's current status (cards appear, resolve, gray out).
      if (raw.type === 'session.interaction') {
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        queryClient.invalidateQueries(trpc.sessions.pendingInteraction.queryFilter());
        return;
      }
      // A user responded to a decision card (approve/explain/revise), possibly on another device.
      // Events are hints, queries are truth — the refetched transcript carries the folded action
      // log, and its row replaces the live-tail original via msgKey dedup.
      if (raw.type === 'session.decision') {
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        return;
      }
      // A message that was only QUEUED inside the backend has now been read by the model (or its
      // injection window closed). It enters the stream HERE, after everything already emitted, and
      // under the ts it was recorded with — which is what a transcript refetch returns, so the live
      // row and the fetched row resolve to one.
      if (raw.type === 'session.message.delivered') {
        const p = raw.payload as { pendingId?: string; messageTs?: string; committedTs?: string } | undefined;
        if (!p) return;
        if (p.pendingId) deliveredPendingIdsRef.current.add(p.pendingId);
        const { pending, committed } = applyDelivered(pendingRef.current, { ...p, sessionId });
        if (committed) {
          setPending(pending);
          setLiveTail((tail) => {
            const next = [...tail, committed];
            return next.length > TAIL_CAP ? next.slice(next.length - TAIL_CAP) : next;
          });
        }
        // Always refetch: another device may receive the commit without ever mounting the chat that
        // saw its pending event. The durable transcript is the convergence source in that case.
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        return;
      }
      // The run was stopped before the model read the message: the row stays, marked unsent, until
      // the user resends it or takes it back to edit — on any device, hence the withdrawn event.
      if (raw.type === 'session.message.unsent' || raw.type === 'session.message.withdrawn') {
        const p = raw.payload as { pendingId?: string } | undefined;
        if (!p?.pendingId) return;
        if (raw.type === 'session.message.unsent') {
          setPending(markPendingUnsent(pendingRef.current, p.pendingId));
        } else {
          deliveredPendingIdsRef.current.add(p.pendingId);
          setPending(withdrawPending(pendingRef.current, p.pendingId));
        }
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        return;
      }
      // Live agent-turn delta — the real turn count that grows as the agent works.
      if (raw.type === 'session.turn') {
        const s = raw.payload as { numTurns?: number } | undefined;
        if (typeof s?.numTurns === 'number') setLiveTurns(s.numTurns);
        return;
      }
      const p = raw.payload as
        | { sessionId?: string; role?: string; text?: string; systemOrigin?: LiveSessionMessage['systemOrigin']; toolName?: string; toolInput?: string; toolDevice?: string; toolDescription?: string; teamAction?: LiveSessionMessage['teamAction']; boardAction?: LiveSessionMessage['boardAction']; worker?: LiveSessionMessage['worker']; noticeLevel?: LiveSessionMessage['noticeLevel']; noticeAction?: LiveSessionMessage['noticeAction']; authAction?: LiveSessionMessage['authAction']; ts?: string; blockId?: string; pending?: boolean; pendingId?: string; subagentId?: string; subagentSpawns?: LiveSessionMessage['subagentSpawns']; subagentType?: string; subagentDescription?: string; subagentModel?: string; subagentEnded?: 'completed' | 'failed' | 'killed'; subagentClean?: boolean; attachments?: LiveSessionMessage['attachments']; decisions?: LiveSessionMessage['decisions'] }
        | undefined;
      if (!p || (p.role !== 'user' && p.role !== 'assistant' && p.role !== 'tool' && p.role !== 'worker-progress' && p.role !== 'thinking')) return;
      // A message written into a running turn's backend, which the model has not read yet. It holds
      // no history entry, and everything the agent is emitting right now was produced without it —
      // so it is held out of the ordered tail entirely until its delivered event commits it. It
      // also settles nothing: it is not agent output, so it does not mark the session streaming.
      // It does invalidate the transcript because phase one is already durable and other devices
      // use that snapshot to recover a pending event they never observed live.
      if (p.role === 'user' && p.pending) {
        const entry: PendingUserMessage = {
          id: p.pendingId,
          ts: p.ts ?? new Date().toISOString(),
          text: p.text ?? '',
          attachments: p.attachments,
          ...(p.systemOrigin ? { systemOrigin: p.systemOrigin } : {}),
        };
        const duplicate = entry.id
          ? pendingRef.current.some((item) => item.id === entry.id)
          : pendingRef.current.some((item) => item.ts === entry.ts);
        if (!duplicate) setPending([...pendingRef.current, entry]);
        // Phase one was persisted before this event, so snapshot readers and later devices can now
        // converge even if this mounted client disappears before delivery.
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        return;
      }
      const compactAuthority = transcript?.sessionId === sessionId && transcript.subagentSummaries !== undefined;
      const msg: LiveSessionMessage = {
        sessionId: p.sessionId ?? sessionId,
        role: p.role,
        blockId: p.blockId,
        text: p.text ?? '',
        systemOrigin: p.systemOrigin,
        toolName: p.toolName,
        toolInput: p.toolInput,
        toolDevice: p.toolDevice,
        toolDescription: p.toolDescription,
        teamAction: p.teamAction,
        boardAction: p.boardAction,
        worker: p.worker,
        noticeLevel: p.noticeLevel,
        noticeAction: p.noticeAction,
        authAction: p.authAction,
        ts: p.ts ?? new Date().toISOString(),
        // Without these the live row is indistinguishable from the main agent's own output: it
        // renders at the top level while the turn runs, then jumps into its subagent block when
        // the transcript refetches.
        subagentId: p.subagentId,
        subagentSpawns: p.subagentSpawns,
        subagentType: p.subagentType,
        subagentDescription: p.subagentDescription,
        subagentModel: p.subagentModel,
        subagentEnded: p.subagentEnded,
        subagentClean: p.subagentClean,
        attachments: p.attachments,
        decisions: p.decisions,
      };
      // The authoritative text for a previewed block: retire the preview in the SAME state update
      // that appends the message, so the row is replaced rather than briefly doubled.
      if (p.role === 'assistant' && !p.noticeLevel && !p.subagentId) {
        setAssistantPreview((prev) => finalizeAssistantPreview(prev, p.blockId));
      }
      if (p.role === 'thinking' && !p.subagentId) {
        setThinkingPreview((prev) => finalizeAssistantPreview(prev, p.blockId));
      }
      // A worker's interim reply is not the lead producing output: it must not read as the lead
      // streaming, which would flip an idle lead to running until the quiet gap elapses.
      if (!p.noticeLevel && p.role !== 'worker-progress') {
        setStreaming(true);
        if (idleTimer.current) clearTimeout(idleTimer.current);
        idleTimer.current = setTimeout(() => setStreaming(false), STREAM_IDLE_MS);
      }
      setLiveTail((prev) => appendLiveTail(prev, msg, compactAuthority));
      if (compactAuthority && p.subagentId) {
        invalidateTranscriptQuery(queryClient, trpc, sessionId);
        invalidateActiveSubagentTranscriptQueries(queryClient, trpc, sessionId);
        return;
      }
      // Reconcile the authoritative history (finalized turns) — the tail de-dups against it.
      invalidateTranscriptQuery(queryClient, trpc, sessionId);
    },
    { sessionId },
  );

  // Snapshot + delta: event wins once received; snapshot restores state before that; heuristic last.
  const running = resolveRunning(statusRunning, snapshotRunning, streaming);
  const backgroundRunning = resolveBackgroundRunning(statusBackground, snapshotBackgroundRunning);
  const contextUsage = resolveContextUsage(liveContextUsage, options.contextUsage);
  const currentLiveTodos = liveTodos?.sessionId === sessionId ? liveTodos.snapshot : null;
  const todos = resolveTodos(currentLiveTodos, options.todos);
  return {
    liveTail, getMessageSnapshot, streaming, running, backgroundRunning, liveTurns,
    contextUsage, todos, streamingText: assistantPreview.active?.text ?? null,
    thinkingText: thinkingPreview.active?.text ?? null, pendingUser,
  };
}
