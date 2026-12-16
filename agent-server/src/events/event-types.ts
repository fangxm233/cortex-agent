import type {
  AttachmentMeta,
  AuthNoticeAction,
  ChatNoticeLevel,
  NoticeAction,
  SessionContextUsage,
  TodoSnapshot,
} from '@core/types/agent-types.js';
import type { SubagentSpawnRef } from '@core/subagent-spawn.js';
import type { TeamActionRef, TeamWorkerRef } from '@core/team-action.js';
import type { BoardActionRef } from '@core/board-action.js';
import type { AgendaReminderFired } from '@core/types/agenda.js';

export type AuthErrorKind = 'login_required' | 'oauth_expired' | 'invalid_api_key' | 'unauthorized' | 'invalid_grant';

// ── User-facing events (§5.1) ────────────────────────────────────────────────

/** All CortexEvent variants.  `ts` is ISO-8601, injected by EventBus.publish(). */
export type CortexEvent =
  // Message / interaction
  // `pending` marks a user message written into a live turn's backend stdin but not yet read by the
  // model. It is NOT in conversation history yet — clients show it as a provisional row pinned below
  // everything the agent is currently emitting, and `session.message.delivered` later commits it.
  // `subagentId` groups rows a native subagent produced under one `Agent`/`Task` call. It is set on
  // the spawning call's own row too, which therefore anchors the group at the right position in the
  // stream; every later row carrying the same id is that subagent's work. Absent = main agent.
  | { type: 'session.message';        ts: string; sessionId: string; channel: string; role: 'user' | 'assistant' | 'thinking' | 'tool' | 'worker-progress'; text: string; toolName?: string; toolInput?: string; toolDevice?: string; toolDescription?: string; teamAction?: TeamActionRef; boardAction?: BoardActionRef; worker?: TeamWorkerRef; blockId?: string; noticeLevel?: ChatNoticeLevel; noticeAction?: NoticeAction; authAction?: AuthNoticeAction; pending?: boolean; pendingId?: string; subagentId?: string; subagentSpawns?: SubagentSpawnRef[]; subagentType?: string; subagentDescription?: string; subagentModel?: string; subagentClean?: boolean; attachments?: AttachmentMeta[]; decisions?: { id: string; title: string; decision: string; context: string; reasoning: string; actions: { action: 'approve' | 'explain' | 'revise'; message?: string; ts: string }[] }[] }
  // A user responded to an agent-announced decision card (`sessions.respondDecision`). Other open
  // clients patch the matching card's action log in place; the transcript stays authoritative.
  | { type: 'session.decision';       ts: string; sessionId: string; channel: string; decisionId: string; action: 'approve' | 'explain' | 'revise'; message?: string }
  // Token-level preview of an assistant text block still being generated. `text` is the INCREMENT
  // since the previous event of that `blockId`, never the accumulated total; `seq` starts at 0 per
  // block. Superseded by the `session.message` carrying the same `blockId`, which is authoritative.
  // Never persisted (not in conversation history, not in the event log) — a dropped delta costs a
  // moment of preview, nothing more.
  | { type: 'session.message.delta';  ts: string; sessionId: string; channel: string; blockId: string; text: string; seq: number; kind?: 'thinking' }
  | { type: 'session.status';         ts: string; sessionId: string; channel: string; running: boolean; backgroundRunning?: boolean }
  | { type: 'session.turn';           ts: string; sessionId: string; channel: string; numTurns: number }
  // A conversation turn really ended (not a rate-limit pause that will auto-resume). `trigger` names
  // how the turn's opening message arrived: a delivery origin (`web-user` is a human typing in the
  // session's own chat), or `platform` for an inbound chat-platform message, or the surface trigger
  // (`edit-retry`, `ask-user-question`). Internal: not written to the event log (the transcript has
  // the text) and not offered to UI subscribers.
  // `executionId`: the turn's run, null when it failed before one opened.
  | { type: 'session.turn.completed'; ts: string; sessionId: string; channel: string; status: 'completed' | 'failed' | 'stopped'; finalOutput: string; trigger: string; executionId?: string | null }
  // The agent's task list changed (a TodoWrite call). Replace-all: `snapshot` is the complete
  // list, so clients store rather than merge, and the newest event always wins. Delta half of
  // snapshot+delta — `SessionInfo.todos` is the queryable snapshot.
  | { type: 'session.todos';          ts: string; sessionId: string; channel: string; snapshot: TodoSnapshot }
  | ({ type: 'session.context-usage'; ts: string; sessionId: string; channel: string } & SessionContextUsage)
  | { type: 'session.context-compacted'; ts: string; sessionId: string; channel: string; status: 'compacted'; contextUsage: SessionContextUsage | null }
  // Mid-turn injection commit: a message injected into a live turn has now been CONSUMED by the
  // model (the backend's replay echo), or its injection window closed without that ever happening.
  // Writing to the backend's stdin only queues it — it may sit there for seconds — so this, not the
  // write, is when it enters conversation history. `messageTs` is the ts the pending
  // `session.message` was published with (the provisional row's key); `committedTs` is the history
  // ts, which is what a transcript refetch returns — clients re-key the row to it so the live row
  // and the fetched row resolve to one.
  | { type: 'session.message.delivered'; ts: string; sessionId: string; channel: string; pendingId: string; messageTs: string; committedTs: string }
  // The run a pending message went into was stopped before the model read it. The row stays where it
  // is, marked unsent, until the user resends it or takes it back to edit — which publishes
  // `session.message.withdrawn` so every client drops the row.
  | { type: 'session.message.unsent';  ts: string; sessionId: string; channel: string; pendingId: string; messageTs: string }
  | { type: 'session.message.withdrawn'; ts: string; sessionId: string; channel: string; pendingId: string }
  // Message edit + rewind: the session transcript changed shape (turns ≥ turnIndex rolled back).
  // Content-free hint — live clients drop buffered live tails and refetch the transcript.
  | { type: 'session.rewound';        ts: string; sessionId: string; channel: string; turnIndex: number }
  // Sensitive DEBUG data stays in the authoritative transcript query. This content-free hint only
  // asks an open client to refetch after prompt/result sidecars are durably appended.
  | { type: 'session.debug.updated';  ts: string; sessionId: string; channel: string }
  // A tool call's returned images were filed and attached to its row. Content-free: clients
  // refetch the transcript, which carries the attachment paths.
  | { type: 'session.tool-images';    ts: string; sessionId: string; channel: string }
  // A session's board binding changed. Content-free: clients refetch the session record, which
  // carries boardId.
  | { type: 'session.board';          ts: string; sessionId: string; channel: string }
  // Sessions (a lead with its workers) or a whole project were deleted by the user. Content-free:
  // clients refetch the session and project lists.
  | { type: 'session.deleted';        ts: string; sessionIds: string[]; projectId: string }
  | { type: 'project.deleted';        ts: string; projectId: string }
  // The set of projects changed — created or deleted here, or a project directory added, removed or
  // renamed outside the server. Content-free: clients refetch the project list.
  | { type: 'projects.changed';       ts: string }
  | { type: 'plan.submitted';         ts: string; requestId: string; channel: string; sessionId: string; planContent: string; toolInput: any; dryRun?: boolean }
  | { type: 'plan.approved';          ts: string; channel: string; executionId: string }
  | { type: 'ask-user.requested';     ts: string; requestId: string; channel: string; sessionId: string; questions: any[]; level?: 'info' | 'warning' | 'error'; dryRun?: boolean; extensionUiId?: string; blocking?: boolean }
  | { type: 'ask-user.answered';      ts: string; channel: string; requestId?: string; sessionId: string; answer: string }
  // Interaction entity state-change notification (web-interactions-redesign): published on
  // creation AND on every status transition. Carries no content payload — clients treat it as
  // a hint and refetch the authoritative transcript ("events as hints, queries as truth").
  | { type: 'session.interaction';    ts: string; sessionId: string; channel: string; interactionId: string; kind: 'ask-user' | 'plan-approval'; status: 'pending' | 'answered' | 'approved' | 'rejected' | 'expired' | 'cancelled' }

  // Agent lifecycle
  | { type: 'agent.started';          ts: string; channel: string; executionId: string; backend: string }
  | { type: 'agent.completed';        ts: string; executionId: string; cost: number; durationMs: number }
  | { type: 'agent.failed';           ts: string; executionId: string; error: string }
  | { type: 'agent.superseded';       ts: string; executionId: string; reason: string }

  // Authentication lifecycle
  // `connection`: the account the credential belongs to; null is the provider's default login.
  | { type: 'auth.required';          ts: string; backend: 'claude' | 'pi'; provider: string; connection?: string | null; authType: 'oauth' | 'api_key' | null; kind: AuthErrorKind; channel: string | null; sessionId: string | null }
  | { type: 'auth.recovered';         ts: string; backend: 'claude' | 'pi'; provider: string; connection?: string | null }

  // Boards. Content-free change hints. `board.updated`: the registry record, the board directory
  // (board.html, assets, decisions.jsonl) or the set of bound sessions changed — clients refetch
  // boards.* and re-render an open body; `projectId` feeds the subscribe post-filter.
  // `board.style-updated`: the user override stylesheet changed — clients refetch boards.style.
  | { type: 'board.updated';          ts: string; boardId: string; projectId: string }
  | { type: 'board.style-updated';    ts: string }

  // Agenda. `agenda.changed`: an item or the settings changed — a content-free hint, clients refetch
  // agenda.*; `projectId` is set when one project's items alone changed. `agenda.reminder`: a
  // reminder fired (also kept in the agenda's recent list for clients that were offline).
  | { type: 'agenda.changed';         ts: string; projectId?: string }
  | ({ type: 'agenda.reminder';       ts: string } & AgendaReminderFired)

  // System
  | { type: 'system.notice';          ts: string; level: 'info' | 'warning' | 'error'; text: string; title?: string }
  | { type: 'config.changed';         ts: string; section: 'models' | 'preferences' }
  | { type: 'llm.active-count-delta'; ts: string; delta: number }
  | { type: 'rate-limit.changed';     ts: string }

    // ── Meta-events (EventBus / EventLogger infrastructure) ───────────────────
  // Audit
  | { type: 'ui.mutate-invoked';        ts: string; op: string; args: unknown; result: { ok: boolean; code?: string } | null; client?: 'desktop' | 'android' | 'browser' | null }

    // ── Meta-events (EventBus / EventLogger infrastructure) ───────────────────
  | { type: 'event-bus.handler-failed'; ts: string; handlerType: string; error: string }
  | { type: 'event-logger.dropped';     ts: string; droppedSeq: number; droppedType: string };

/**
 * Distributive Omit — correctly removes a key from each union member.
 * Plain `Omit<CortexEvent, 'ts'>` is non-distributive and collapses the union
 * to only shared properties.  Use this when you need per-member omission.
 */
export type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;

/** Argument type for EventBus.publish — CortexEvent without the injected `ts` field. */
export type CortexEventInput = DistributiveOmit<CortexEvent, 'ts'>;
