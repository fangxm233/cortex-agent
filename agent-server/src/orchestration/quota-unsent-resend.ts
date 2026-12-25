// A person's message that the quota gate held on a chat platform (Slack, Feishu, …) has no unsent
// row to resend from, so it is sent again on its own once the quota allows: by the recovery pass
// when auto-resume is on, or at once by the held-work panel's "send now". The web chat keeps its
// own unsent row, which the person resends or edits; it is sent here only by "send now".
//
// Exactly once: taking the record out of the pending-injection store is the claim. Whoever takes
// it (this pass, "send now", the web row's resend) sends it; everyone else finds it gone.
import type { IncomingMessage, PlatformAdapter } from '@platform/index.js';
import { getSettings } from '@core/settings.js';
import { runRegistry } from '@core/run-registry.js';
import { createLogger } from '@core/log.js';
import { isRebuildHeld } from '@domain/system/rebuild-hold.js';
import { pendingInjectionRepo, type PendingInjectionRecord } from '@store/pending-injection-repo.js';
import type { AgentRunnerCtx } from './agent-runner-ctx.js';
import { conduitQueues } from './conduit-queue.js';
import { forgetPlatformHoldNotice, isWebChannel } from './quota-delivery-notices.js';
import { quotaTurnContext, turnQuotaPause, type QuotaTurnContext } from './quota-turn-admission.js';
import { orchestrationBus } from './runtime.js';
import { WEB_UI_SENDER } from './session-gateway.js';

const log = createLogger('quota-unsent-resend');

/** Sender for a held message whose platform sender was not kept (held before it was). */
const RESEND_SENDER = WEB_UI_SENDER;

export interface UnsentResendDeps {
  list: () => Promise<PendingInjectionRecord[]>;
  take: (sessionId: string, id: string) => Promise<PendingInjectionRecord | null>;
  restore: (record: PendingInjectionRecord) => Promise<void>;
  context: (channel: string) => Promise<QuotaTurnContext>;
  /** No hard latch on the account, so an automatic re-send is not simply refused again. */
  admitted: (context: QuotaTurnContext) => boolean;
  busy: (channel: string) => boolean;
  route: (ctx: AgentRunnerCtx) => Promise<void>;
  withdrawn: (record: PendingInjectionRecord) => void;
}

function defaultDeps(): UnsentResendDeps {
  return {
    list: () => pendingInjectionRepo.listAll(),
    take: (sessionId, id) => pendingInjectionRepo.takeUnsent(sessionId, id),
    restore: (record) => pendingInjectionRepo.add(record),
    context: quotaTurnContext,
    admitted: (context) => !turnQuotaPause(context.selection, 'human'),
    busy: (channel) => isRebuildHeld() || conduitQueues.has(channel) || runRegistry.getOwnByChannel(channel).length > 0,
    route: routeThroughRunner,
    withdrawn: (record) => orchestrationBus()?.publish({
      type: 'session.message.withdrawn', sessionId: record.sessionId, channel: record.channel, pendingId: record.id,
    }),
  };
}

/** A message the quota gate kept unsent (not one a stopped run left unread). */
export function isQuotaHeld(record: PendingInjectionRecord): boolean {
  return !!record.unsentAt && record.id.startsWith('quota:');
}

/** Held on a chat platform, so the recovery pass sends it again on its own. */
export function isAutoResendable(record: PendingInjectionRecord): boolean {
  return isQuotaHeld(record) && !isWebChannel(record.channel);
}

export async function hasAutoResendable(list: () => Promise<PendingInjectionRecord[]> = () => pendingInjectionRepo.listAll()): Promise<boolean> {
  return getSettings().autoResume && (await list()).some(isAutoResendable);
}

/** The held message again, as the same person's message in the same place. */
export function resendMessage(record: PendingInjectionRecord): IncomingMessage {
  return {
    ref: {
      conduit: record.channel, messageId: record.messageId,
      ...(record.threadAnchorId ? { threadId: record.threadAnchorId } : {}),
    },
    text: record.text,
    senderId: record.senderId ?? RESEND_SENDER,
    isBot: false,
    kind: 'user',
    raw: { source: 'quota-unsent-resend' },
    ...(record.attachments?.length ? { webAttachments: record.attachments } : {}),
  } as IncomingMessage;
}

async function resendOne(
  record: PendingInjectionRecord, adapter: PlatformAdapter, deps: UnsentResendDeps,
): Promise<boolean> {
  const taken = await deps.take(record.sessionId, record.id);
  if (!taken) return false; // sent or withdrawn by someone else meanwhile
  deps.withdrawn(taken);
  forgetPlatformHoldNotice(taken.channel);
  const message = resendMessage(taken);
  await Promise.resolve().then(() => adapter.unmarkQueued(message.ref)).catch(() => {});
  log.info(`Re-sending held input ${taken.id} on ${taken.channel}`);
  try {
    // The quota gate lets a person's turn through; one the provider then refuses waits as a resume.
    await deps.route({
      message, channel: taken.channel, adapter,
      threadAnchorId: taken.threadAnchorId ?? null, hasFiles: false,
      userMessage: taken.text, agentMessage: taken.agentMessage ?? taken.text,
    });
    return true;
  } catch (error) {
    await deps.restore(taken).catch(() => {});
    log.warn(`Held input ${taken.id} not re-sent: ${String(error)}`);
    return false;
  }
}

/** Is this record's session still the one its channel runs on, with the quota open for it? */
async function sendable(record: PendingInjectionRecord, deps: UnsentResendDeps, checkQuota: boolean): Promise<boolean> {
  if (deps.busy(record.channel)) return false;
  const context = await deps.context(record.channel).catch(() => null);
  if (!context?.target || context.target.sessionId !== record.sessionId) return false;
  return !checkQuota || deps.admitted(context);
}

/**
 * The recovery pass: send again every chat-platform message the quota held, oldest first, one
 * per channel (the rest queue behind it). Returns the channels a message went to.
 */
export async function resendHeldHumanInput(
  adapter: PlatformAdapter, overrides: Partial<UnsentResendDeps> = {},
): Promise<Set<string>> {
  const deps = { ...defaultDeps(), ...overrides };
  const sent = new Set<string>();
  if (!getSettings().autoResume) return sent;
  for (const record of (await deps.list()).filter(isAutoResendable)) {
    if (sent.has(record.channel)) {
      // Behind the first: a channel runs one turn at a time, and the queue keeps their order.
      if (await resendOne(record, adapter, deps)) sent.add(record.channel);
      continue;
    }
    if (!await sendable(record, deps, true)) continue;
    if (await resendOne(record, adapter, deps)) sent.add(record.channel);
  }
  return sent;
}

/** "Send now" for one session: its quota-held messages go at once, on any surface. */
export async function sendSessionUnsentNow(
  sessionId: string, adapter: PlatformAdapter, overrides: Partial<UnsentResendDeps> = {},
): Promise<number> {
  const deps = { ...defaultDeps(), ...overrides };
  const records = (await deps.list()).filter(record => record.sessionId === sessionId && isQuotaHeld(record));
  const first = records[0];
  if (!first || !await sendable(first, deps, false)) return 0;
  let count = 0;
  for (const record of records) if (await resendOne(record, adapter, deps)) count++;
  return count;
}

/** "Discard": the session's chat-platform held messages are dropped rather than sent again later.
 *  (A web conversation's unsent rows stay in its chat for the person to resend or edit.) */
export async function dropSessionAutoResend(
  sessionId: string, adapter: PlatformAdapter | null, overrides: Partial<UnsentResendDeps> = {},
): Promise<number> {
  const deps = { ...defaultDeps(), ...overrides };
  let count = 0;
  for (const record of (await deps.list()).filter(item => item.sessionId === sessionId && isAutoResendable(item))) {
    const taken = await deps.take(record.sessionId, record.id);
    if (!taken) continue;
    count++;
    deps.withdrawn(taken);
    forgetPlatformHoldNotice(taken.channel);
    if (adapter) await Promise.resolve().then(() => adapter.unmarkQueued(resendMessage(taken).ref)).catch(() => {});
  }
  return count;
}

// Dynamic import keeps the runner -> admission -> this module direction acyclic at initialization.
async function routeThroughRunner(ctx: AgentRunnerCtx): Promise<void> {
  const { agentRunner } = await import('./agent-runner.js');
  await agentRunner.route(ctx);
}
