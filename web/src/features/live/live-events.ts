import type { TrpcConnState } from '@/features/connection/connection-status';

// Pure logic for the shared live-event stream (see LiveEventsProvider).
//
// WHY THIS EXISTS: tRPC's httpSubscriptionLink opens ONE EventSource per `subscribe()` call — it does
// not multiplex. The UI used to open one per live surface (chat / rail / threads / tasks / notifications
// / a connectivity probe), which on the workbench meant SIX concurrent SSE connections — exactly the
// per-origin cap a browser allows over plain HTTP/1.1. With the budget spent, every later request
// (attachment thumbnails, uploads, file downloads) queued forever. Over the Cloudflare tunnel the
// browser speaks HTTP/2 and multiplexes, which is why this only bit direct http://host:port access.
//
// The server's `createSubscription` already takes a list of event types and post-filters by
// session/project/execution id, so ONE stream carrying the union of all types is natively supported;
// the fan-out (and the scope filter) then happens here, client-side.

export interface LiveEvent {
  type: string;
  ts?: string;
  /** The raw bus event, as wrapped by the server (`{ type, ts, payload: event }`). */
  payload?: unknown;
}

/** Listener scope. `sessionId` reproduces the server's per-session post-filter client-side. */
export interface LiveScope {
  sessionId?: string;
}

/** Center-chat session lifecycle (workbench chat, rail dots, DM notifications).
 *  `session.message.delivered` commits a message that was written into a running turn's backend but
 *  not yet read by the model: it moves the provisional row into the stream under the ts the record
 *  carries. Unlike the token-level preview it is rare and load-bearing, so it rides the shared
 *  stream — and it is not session-scoped-only on the server, so the shared stream does receive it. */
export const SESSION_LIVE_EVENTS = [
  'session.message',
  'session.message.delivered',
  // A pending message whose run was stopped before the model read it, and its later removal once
  // the user resent it or took it back to edit (possibly on another device).
  'session.message.unsent',
  'session.message.withdrawn',
  'session.status',
  'session.turn',
  'session.context-usage',
  // Task list. Low rate (roughly one per completed step, not per token) and every event
  // carries the complete list, so it rides the shared unscoped stream rather than needing a
  // session-scoped subscription of its own.
  'session.todos',
  'session.context-compacted',
  'session.interaction',
  // A user responded to an agent-announced decision card (approve/explain/revise) — possibly on
  // ANOTHER device. Content-free hint for this surface: refetch the transcript to converge.
  'session.decision',
  'session.rewound',
  'session.debug.updated',
  // A tool call's returned images were filed onto its row: refetch to pick them up.
  'session.tool-images',
] as const;

/**
 * Token-level assistant streaming. Deliberately NOT part of the shared union below.
 *
 * The server delivers `session.message.delta` only to a subscription that names the session it
 * belongs to (`SESSION_SCOPED_ONLY` in agent-server `domain/ui-service/subscribe.ts`): a preview is
 * renderable by exactly one surface — the chat showing that session — and an app-wide stream taking
 * every session's previews would fill its 256-slot server queue and drop-oldest the status / board
 * / system events it exists to deliver. The shared stream is unscoped by design, so it could not
 * receive these anyway.
 *
 * They therefore ride a small dedicated subscription owned by the open chat
 * (`workbench/useAssistantDeltaStream`): id-scoped, higher-volume, open only while the surface that
 * renders it is. The execution log drawer — the other high-volume surface — does not stream at all;
 * it polls `executions.get` while the run is running.
 */
export const ASSISTANT_DELTA_EVENTS = ['session.message.delta'] as const;

/** Server-classified system broadcasts (restart, hot-reload, disk, rate-limit). */
export const SYSTEM_LIVE_EVENTS = ['system.notice'] as const;

/** Structured config-change hints. Queries remain the authoritative source. */
export const CONFIG_LIVE_EVENTS = ['config.changed'] as const;

/** Provider rate-limit state changed; consumers refetch the authoritative snapshot. */
export const RATE_LIMIT_LIVE_EVENTS = ['rate-limit.changed'] as const;

/** Board changes: a board's record, directory or bound sessions (`board.updated`), a session's
 *  binding (`session.board`), and the user's override stylesheet (`board.style-updated`). */
export const BOARD_LIVE_EVENTS = ['board.updated', 'session.board', 'board.style-updated'] as const;

/** Sessions or a whole project were deleted (possibly on another device), or the set of projects
 *  changed (created from any client, or a project directory added outside the server): refetch the lists. */
export const CATALOG_LIVE_EVENTS = ['session.deleted', 'project.deleted', 'projects.changed'] as const;

/** Agenda: `agenda.changed` is a content-free hint (refetch agenda queries); `agenda.reminder`
 *  carries the reminder that fired, for the toast / OS notification. */
export const AGENDA_LIVE_EVENTS = ['agenda.changed', 'agenda.reminder'] as const;

/**
 * The FIXED union the shared stream subscribes to. Fixed rather than reference-counted over the
 * mounted listeners: the union is small and known, and a dynamic one would tear down and re-open the
 * SSE every time a live surface mounts/unmounts. It costs nothing in bandwidth either — the app
 * already received every session event unscoped (DM notifications did). Adding a new live event type
 * means adding it to its group above; `live-events.test.ts` asserts every group is contained here.
 */
export const LIVE_EVENT_TYPES: readonly string[] = [
  ...SESSION_LIVE_EVENTS,
  ...SYSTEM_LIVE_EVENTS,
  ...CONFIG_LIVE_EVENTS,
  ...RATE_LIMIT_LIVE_EVENTS,
  ...BOARD_LIVE_EVENTS,
  ...CATALOG_LIVE_EVENTS,
  ...AGENDA_LIVE_EVENTS,
];

/**
 * True for a `config.changed` whose section is one `config.get` actually reports, i.e. one that
 * makes the cached snapshot stale:
 *   - `models`    — models.json reloaded successfully.
 *   - `preferences` — the display language was switched (from `!lang` or another open surface);
 *                     the SPA reads its own vocabulary out of that snapshot, so it must refetch.
 * Any other section is a write the snapshot does not carry — invalidating on it would be noise.
 */
export function isConfigSnapshotChanged(ev: LiveEvent): boolean {
  if (ev.type !== 'config.changed' || !ev.payload || typeof ev.payload !== 'object') return false;
  const section = (ev.payload as { section?: unknown }).section;
  return section === 'models' || section === 'preferences';
}

/** The event's session id, when it carries one. */
function eventSessionId(ev: LiveEvent): string | null {
  const p = ev.payload;
  if (!p || typeof p !== 'object') return null;
  const sid = (p as { sessionId?: unknown }).sessionId;
  return typeof sid === 'string' && sid ? sid : null;
}

/**
 * Should this listener receive this event? Type must be in the listener's set; a scoped listener
 * additionally drops events belonging to a DIFFERENT session — but an event carrying no sessionId
 * passes, exactly like the server's `if (sessionId && event.sessionId && …)` post-filter
 * (agent-server `domain/ui-service/subscribe.ts`). Keeping that parity is what makes moving a
 * previously server-scoped subscription onto the shared stream behaviour-preserving.
 */
export function matchesLiveEvent(
  ev: LiveEvent,
  types: readonly string[],
  scope?: LiveScope,
): boolean {
  if (!types.includes(ev.type)) return false;
  const want = scope?.sessionId;
  if (!want) return true;
  const got = eventSessionId(ev);
  return got === null || got === want;
}

/** A registered listener: which event types it wants, an optional scope, and its callback. */
export interface LiveListener {
  types: readonly string[];
  scope?: LiveScope;
  fn: (ev: LiveEvent) => void;
}

/**
 * Fan one event out to the matching listeners. Returns how many received it. A listener that throws
 * is contained: one broken surface must not tear down the stream every other surface depends on
 * (with per-hook subscriptions a throw only killed that hook's own connection; now it would take
 * everything down). Callers pass a SNAPSHOT of the listener set — a handler may register or
 * unregister listeners while this runs.
 */
export function dispatchLiveEvent(listeners: readonly LiveListener[], ev: LiveEvent): number {
  let delivered = 0;
  for (const l of listeners) {
    if (!matchesLiveEvent(ev, l.types, l.scope)) continue;
    delivered++;
    try {
      l.fn(ev);
    } catch {
      // Contained on purpose — see above.
    }
  }
  return delivered;
}

/** Connection-state accumulator: the has-ever-connected latch + the reconnect counter. */
export interface ConnAccum {
  hasConnected: boolean;
  /** Bumped each time the stream re-enters `pending` AFTER a drop — i.e. a real reconnect.
   *  Consumers that lost events while the stream was down refetch when this changes. */
  epoch: number;
  /** Internal: the stream left `pending` after having connected, so the next connect is a RE-connect. */
  down: boolean;
}

export function initialConnAccum(): ConnAccum {
  return { hasConnected: false, epoch: 0, down: false };
}

/**
 * Fold one tRPC connection state into the accumulator. Replaces the per-hook `wasConnected` flag
 * every live-sync hook used to keep (they each refetched on re-entering `pending`): with one shared
 * stream there is one latch and one epoch, so a drop triggers exactly one coordinated refetch round.
 */
export function applyConnState(prev: ConnAccum, state: TrpcConnState): ConnAccum {
  if (state !== 'pending') {
    // Only a departure from an established connection counts as a drop.
    return prev.hasConnected && !prev.down ? { ...prev, down: true } : prev;
  }
  if (!prev.hasConnected) return { hasConnected: true, epoch: prev.epoch, down: false };
  if (prev.down) return { hasConnected: true, epoch: prev.epoch + 1, down: false };
  return prev;
}

/** First retry delay after the shared stream dies, in ms. */
export const LIVE_RETRY_BASE_MS = 1_000;
/** Ceiling for the retry backoff, in ms. A tab left open overnight must still find its way back. */
export const LIVE_RETRY_MAX_MS = 30_000;

/**
 * Backoff for re-opening the shared stream after a TERMINAL transport error.
 *
 * tRPC's httpSubscriptionLink only recovers by itself INSIDE a live stream (an `error` event that
 * leaves the EventSource in CONNECTING, or a retryable serialized error). Anything that kills the
 * request itself — a 401 after the session expires, a 302 to an SSO login page, a 502 while the
 * server restarts, a blocking extension — arrives as `onError` and ends the subscription for good.
 * Without a retry the page then keeps working (queries ride a separate link) while receiving no live
 * events at all: no streaming replies, no rail dots, and a connectivity badge stuck on "connecting"
 * because the stream never reached `pending` even once.
 *
 * Doubling from 1s to a 30s ceiling: fast enough that a one-second blip is invisible, slow enough
 * that a server that stays down is not hammered. Deterministic (no jitter) — there is ONE stream per
 * client, so retries cannot stampede from within a page, and a predictable delay stays testable.
 */
export function liveRetryDelayMs(failures: number): number {
  const step = Math.max(0, Math.floor(failures));
  return Math.min(LIVE_RETRY_MAX_MS, LIVE_RETRY_BASE_MS * 2 ** step);
}
