//
//         Direction of imports matters here: this module imports `agent-runner`, never the other
//         way round, so a delivering module never closes a cycle back through the turn
//         (.dependency-cruiser.cjs `no-circular` locks it).
import type { IncomingMessage, PlatformAdapter } from '@platform/index.js';
import { SYNTHETIC_CALLBACK_SENDER } from '@platform/types.js';
import type { AttachmentMeta } from '@domain/ui-service/types.js';
import type { SystemTurnOrigin } from '@core/types/agent-types.js';
import { createLogger } from '@core/log.js';
import { agentRunner, type AgentRunnerCtx } from './agent-runner.js';
import { orchestrationAdapter } from './runtime.js';
import type { TurnMutationRelease } from './turn-mutation-lock.js';
import type { DeferredDeliveryBatch } from '@store/deferred-delivery-repo.js';
import { deferUnavailableTurn } from './quota-turn-admission.js';

const log = createLogger('session-gateway');

/** Sender id for web-originated user turns. Distinct from SYNTHETIC_CALLBACK_SENDER so the message
 *  flows through route as a real user message (not a self-consumed callback). */
export const WEB_UI_SENDER = 'cortex-web-ui';

/**
 * Why a turn is being delivered. Each origin fixes the sender id, the systemOrigin tag, the
 * messageId prefix and `raw.source` — see `ORIGINS`.
 */
export type DeliveryOrigin =
  | 'web-user'          // a human typed it in the web chat (or re-sent it after an edit)
  | 'agent-result'      // a backgrounded `agent` run reporting its result
  | 'ask-user-answer'   // the answer to a non-blocking `cortex_ask_user`
  | 'resume'            // the rate-limit resume reminder
  | 'deferred'          // automatic reports a quota pause held, delivered together as one batch
  | 'external-signal'   // a waitpoint fired — an external process reported it finished
  | 'monitor'           // a monitor's command printed lines, or the monitor ended
  | 'reminder'          // an agenda reminder for an item that wakes this session
  | 'team-lead'         // a team lead handing work to one of its workers
  | 'worker-result'     // a worker reporting the end of a turn to its lead
  | 'worker-question'   // a worker's pending question or plan, forwarded to its lead
  | 'scheduled';        // a schedule fired: the prompt that opens its run session

interface OriginSpec {
  senderId: string;
  /** Absent ⇒ the message carries no `systemOrigin` (a chat surface draws it as a user bubble). */
  systemOrigin?: SystemTurnOrigin;
  /** `cb` mints `cb_<tag>_<now>`; the others mint `<prefix>_<now>`. */
  prefix: 'web' | 'resume' | 'cb';
  rawSource: string;
}

/**
 * Reports and human replies use `WEB_UI_SENDER` so they may fold into an active turn. A waitpoint
 * report keeps its callback id and source, but is injectable too. `SYNTHETIC_CALLBACK_SENDER`
 * reserves a separate opening turn for scheduled work and quota resumes; origin metadata, not
 * the shared sender id, determines whether a message is automatic.
 */
const ORIGINS: Record<DeliveryOrigin, OriginSpec> = {
  'web-user':         { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui' },
  'agent-result':     { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'agent-result' },
  'ask-user-answer':  { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui' },
  'resume':           { senderId: SYNTHETIC_CALLBACK_SENDER, prefix: 'resume', rawSource: 'rate-limit-resume', systemOrigin: 'resume' },
  'deferred':         { senderId: SYNTHETIC_CALLBACK_SENDER, prefix: 'resume', rawSource: 'deferred-delivery', systemOrigin: 'deferred' },
  'external-signal':  { senderId: WEB_UI_SENDER,             prefix: 'cb',     rawSource: 'external-signal', systemOrigin: 'external-signal' },
  // Injectable like `agent-result`: an event for a busy session folds into its live turn.
  'monitor':          { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'monitor' },
  'reminder':         { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'reminder' },
  'team-lead':        { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'team-lead' },
  'worker-result':    { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'worker-result' },
  'worker-question':  { senderId: WEB_UI_SENDER,             prefix: 'web',    rawSource: 'web-ui', systemOrigin: 'worker-question' },
  // Synthetic sender: a fire always opens a turn of its own and is never folded into a live one.
  'scheduled':        { senderId: SYNTHETIC_CALLBACK_SENDER, prefix: 'cb',     rawSource: 'scheduled', systemOrigin: 'scheduled' },
};

export interface DeliverToSessionOptions {
  channel: string;
  text: string;
  origin: DeliveryOrigin;
  /** Durable source event identity, retained across a producer retry or daemon restart. */
  deliveryId?: string;
  /** Internal frozen recovery claim; not read from raw/user-supplied payloads. */
  deferredBatch?: DeferredDeliveryBatch;
  attachments?: AttachmentMeta[];
  /** Short label folded into a `cb_` messageId (`cb_<tag>_<now>`). Ignored by the other prefixes. */
  tag?: string;
  /** Extra `raw` fields for this delivery (`raw.source` is the origin's and cannot be overridden). */
  raw?: Record<string, unknown>;
  /** Hand an already-held turn-mutation admission to the turn instead of taking a new one. */
  mutationRelease?: TurnMutationRelease;
  /** The sender keeps the message if a rebuild hold refuses it (see `AgentRunnerCtx`). */
  onRebuildHold?: () => Promise<void> | void;
  /** Adapter override. Production leaves it unset and takes the one the runtime holds. */
  adapter?: PlatformAdapter;
  /** Route seam for tests (resume-dispatcher and session-rewind inject their own). */
  route?: (ctx: AgentRunnerCtx) => Promise<void>;
}

/** The one place a synthetic `IncomingMessage` is built. */
export function buildDeliveryMessage(opts: {
  channel: string; text: string; origin: DeliveryOrigin;
  attachments?: AttachmentMeta[]; tag?: string; raw?: Record<string, unknown>;
}): IncomingMessage {
  const spec = ORIGINS[opts.origin];
  const systemOrigin = spec.systemOrigin;
  const messageId = spec.prefix === 'cb'
    ? `cb_${opts.tag ?? opts.origin}_${Date.now()}`
    : `${spec.prefix}_${Date.now()}`;
  return {
    ref: { conduit: opts.channel, messageId },
    text: opts.text,
    senderId: spec.senderId,
    ...(systemOrigin ? { systemOrigin } : {}),
    isBot: false,
    kind: 'user',
    // `source` is the origin's and is not overridable; `tag` mirrors what the wake builder wrote.
    // `deliveryOrigin` lets the turn tell a human-typed message from the origins that share its
    // sender and source (an ask-user answer looks identical otherwise).
    raw: {
      ...opts.raw, source: spec.rawSource, deliveryOrigin: opts.origin,
      ...(spec.prefix === 'cb' ? { tag: opts.tag } : {}),
    },
    // Only web-originated turns carry attachments; the callback shapes had no such field at all.
    ...(spec.prefix === 'web' ? { webAttachments: opts.attachments } : {}),
  };
}

/**
 * Deliver `text` into `channel` as a user turn.
 *
 * Resolves once `route` has admitted the message — which is when it has been injected into the
 * live turn, or queued, or (for an idle channel) run to completion. Callers that hold a lease or a
 * mutation admission across admission await it; fire-and-forget callers do not.
 *
 * Without an adapter, automatic input with an existing target is retained durably. An unresolved
 * target throws back to the source outbox; human input retains the unwired-process no-op.
 */
export async function deliverToSession(opts: DeliverToSessionOptions): Promise<void> {
  const adapter = opts.adapter ?? orchestrationAdapter();
  const message = buildDeliveryMessage({ ...opts, raw: {
    ...opts.raw, ...(opts.deliveryId ? { deliveryId: opts.deliveryId } : {}),
  } });
  const route = opts.route ?? ((ctx: AgentRunnerCtx) => agentRunner.route(ctx));
  const ctx: AgentRunnerCtx = {
    message,
    channel: opts.channel,
    adapter,
    threadAnchorId: null,
    hasFiles: false,
    userMessage: opts.text,
    agentMessage: opts.text,
    ...(opts.mutationRelease ? { mutationRelease: opts.mutationRelease } : {}),
    ...(opts.onRebuildHold ? { onRebuildHold: opts.onRebuildHold } : {}),
    ...(opts.deferredBatch ? { deferredBatch: opts.deferredBatch } : {}),
  };
  if (!adapter) {
    if (await deferUnavailableTurn(ctx)) return;
    log.error(`no adapter; cannot deliver a ${opts.origin} turn on ${opts.channel}`);
    return;
  }
  await route(ctx);
}

/** Fire-and-forget `deliverToSession`: failures surface through the session's own channels. */
export function deliverToSessionDetached(opts: DeliverToSessionOptions): void {
  void deliverToSession(opts).catch(error => log.error(`Detached ${opts.origin} handoff failed: ${String(error)}`));
}
