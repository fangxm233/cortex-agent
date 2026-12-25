/**
 * Mid-turn user-message injection router. The injection itself lives on `AgentRun.steer()`
 * (which installs the backend `InjectionAckSink` and fans acks out as `injection_delivered` /
 * `injection_rejected` RunEvents) and the durable two-phase persistence lives in
 * `orchestration/injection-ledger.ts` (driven by those events).
 *
 * This module only decides *whether* to inject: the cheapest gates first, the run lookup second,
 * then it hands the message to the run and registers the pending record with the ledger. Every
 * refusal leaves no trace so the caller falls through to the normal queue.
 */

import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { randomUUID } from 'node:crypto';
import type { UserMessage } from '../agent-adapter/types.js';
import type { SystemTurnOrigin } from '@core/types/agent-types.js';
import { buildPrompt as buildAgentPrompt } from '../agent-adapter/normalize/prompt-builder.js';
import { SYNTHETIC_CALLBACK_SENDER } from '@platform/types.js';
import type { AttachmentMeta } from '@domain/ui-service/types.js';
import type { PendingInjectionRecord } from '@store/pending-injection-repo.js';
import { resolveWorkspaceRelPath } from '@core/paths.js';
import { copyIntoInputs } from '@core/workspace.js';
import { expandSessionRefs } from '@domain/sessions/session-reference.js';
import type { AgentRun } from '../domain/runs/run.js';
import {
  beginInjection, ensureInjectionObserver, resetInjectionLedger,
  type InjectionLedgerDeps,
} from './injection-ledger.js';

/** The subset of a live registry entry this path needs. The run decides capability itself. */
export interface LiveExecutionLike {
  backend: string;
  run?: AgentRun;
  /** Stable Cortex session the run belongs to. A subagent child registers on its parent's channel
   *  with a null session, so this is what tells the conversation's own run apart from it. */
  trackSessionId?: string | null;
}

/** Everything the injection ledger and the router need, bound by `buildInjectDeps`. */
export interface MidTurnInjectDeps extends InjectionLedgerDeps {
  getLiveExecutions: (channel: string) => LiveExecutionLike[];
  createPendingId?: () => string;
}

export interface MidTurnInjectCtx {
  channel: string;
  /** Stable Cortex track session id. Null (never-used channel) ⇒ nothing to surface against. */
  sessionId: string | null;
  selection?: EngineSelection | null;
  text: string;
  senderId: string;
  /** Set when Cortex authored the report rather than a human (see `SystemTurnOrigin`). Reports
   *  keep this provenance when injected; synthetic scheduled/resume controls take the queue. */
  systemOrigin?: SystemTurnOrigin;
  /** Who wrote the message (`deliveryPurpose`): only a person's message expands the sessions it
   *  links. Absent ⇒ automatic. */
  authoredBy?: 'human' | 'automatic';
  /** The inbound platform message id — the ledger turn's key. */
  messageId: string;
  attachments?: AttachmentMeta[];
  /** The inbound message carries platform files `prepareBackendAttachments` will download, so a
   *  message with no text still qualifies before they are fetched. */
  hasPlatformFiles?: boolean;
  /** A clean session's workspace: the files are copied into its `inputs/` and given from there. */
  workspace?: string | null;
  /** Lazily download platform-native files only after an injectable target is selected. */
  prepareBackendAttachments?: () => Promise<UserMessage['attachments']>;
}

/** Plain messages and reports — text, files, or both — may fold into an in-flight turn. Commands
 * and synthetic session re-entry controls own separate dispatch semantics; edits kill the live
 * execution before routing. */
export function isInjectableMessage(opts: { text: string; senderId: string; hasFiles?: boolean }): boolean {
  const text = (opts.text ?? '').trim();
  if (!text && !opts.hasFiles) return false;
  if (text.startsWith('!')) return false;
  if (opts.senderId === SYNTHETIC_CALLBACK_SENDER) return false;
  return true;
}

/**
 * The newest live run on the channel that belongs to the channel's own session. Background subagent
 * children share the parent's channel and outlive the parent's turn; picking one of them sent the
 * user's message into the child's stdin, where it was swallowed and the conversation never answered.
 * A run nobody records (a session hook's follow-up turn) is skipped too: the ledger writes no rows,
 * so the reply would leave no record — the message takes the queue and gets a turn of its own.
 * Capability is enforced by `run.steer()`, not inspected here.
 */
function selectInjectRun(
  execs: LiveExecutionLike[],
  sessionId: string,
): { run: AgentRun; backend: string } | null {
  let best: { run: AgentRun; backend: string } | null = null;
  for (const exec of execs) {
    if (exec.run?.transcriptRecorded && exec.trackSessionId === sessionId) best = { run: exec.run, backend: exec.backend };
  }
  return best;
}

function buildPendingRecord(
  deps: MidTurnInjectDeps,
  ctx: MidTurnInjectCtx,
  message: UserMessage,
  sessionId: string,
  backend: string,
  ts: string,
): PendingInjectionRecord {
  return {
    id: deps.createPendingId?.() ?? randomUUID(),
    sessionId,
    channel: ctx.channel,
    messageId: ctx.messageId,
    backend,
    selection: ctx.selection ?? null,
    text: ctx.text,
    attachments: ctx.attachments,
    ...(ctx.systemOrigin ? { systemOrigin: ctx.systemOrigin } : {}),
    ...(deps.captureDebug ? { agentMessage: buildAgentPrompt(message.text, message.attachments ?? []) } : {}),
    createdAt: ts,
  };
}

/**
 * Try to deliver `ctx` into the turn already running on its channel.
 *
 * Returns true when the message was accepted by the backend — the caller must then NOT enqueue it.
 * Every rejection path (no live turn, incapable backend, non-plain message, backend refusal)
 * returns false and leaves no trace, so the caller falls through to today's queue behaviour.
 */
export async function tryInjectIntoLiveTurn(
  deps: MidTurnInjectDeps,
  ctx: MidTurnInjectCtx,
): Promise<boolean> {
  const hasFiles = !!ctx.attachments?.length || !!ctx.hasPlatformFiles;
  if (!isInjectableMessage({ text: ctx.text, senderId: ctx.senderId, hasFiles }) || !ctx.sessionId) return false;
  const target = selectInjectRun(deps.getLiveExecutions(ctx.channel), ctx.sessionId);
  if (!target) return false;
  const platformAttachments = ctx.prepareBackendAttachments
    ? await ctx.prepareBackendAttachments()
    : undefined;
  const message = await prepareBackendMessage(ctx, platformAttachments);
  // Every file of a text-less message failed to arrive: the queued turn reports that instead.
  if (!message.text.trim() && !message.attachments) return false;
  const record = buildPendingRecord(deps, ctx, message, ctx.sessionId, target.backend, deps.now());
  const outcome = await target.run.steer(message, record.id);
  if (outcome === 'refused') return false;
  // Subscribe first so the ack cannot race the ledger's phase-one registration, then persist the
  // provisional row. The run keeps the message in its own pending list until the ack arrives.
  ensureInjectionObserver(deps, ctx.channel, ctx.sessionId, target.run);
  await beginInjection(deps, record, target.run);
  return true;
}

async function prepareBackendMessage(
  ctx: MidTurnInjectCtx,
  platformAttachments: UserMessage['attachments'],
): Promise<UserMessage> {
  const platform = platformAttachments ?? [];
  const web = attachmentsForBackend(ctx.attachments, !!ctx.workspace) ?? [];
  const attachments = await intoWorkspace(ctx.workspace ?? null, [...platform, ...web]);
  // Linked sessions ride the steered text only; the pending record keeps the message as typed.
  const references = await expandSessionRefs(ctx.text, {
    currentSessionId: ctx.sessionId, authoredBy: ctx.authoredBy ?? 'automatic', workspace: ctx.workspace,
  });
  return { text: `${references}${ctx.text}`, attachments: attachments.length > 0 ? attachments : undefined };
}

/** The same rule a turn's own files follow (`prepareConversationRequest`): a clean session reads
 *  its attachments from its workspace's `inputs/`. */
async function intoWorkspace(
  workspace: string | null,
  attachments: NonNullable<UserMessage['attachments']>,
): Promise<NonNullable<UserMessage['attachments']>> {
  if (!workspace) return attachments;
  return Promise.all(attachments.map(async (attachment) => ({
    ...attachment, path: await copyIntoInputs(workspace, attachment.path, attachment.name),
  })));
}

/** Resolve UI attachment aliases before handing files to the backend. A clean session keeps the
 *  display name: it is the name the file gets in the workspace. */
function attachmentsForBackend(attachments: AttachmentMeta[] | undefined, keepNames: boolean): UserMessage['attachments'] {
  if (!attachments?.length) return undefined;
  const resolved = attachments.flatMap((attachment) => {
    const localPath = resolveWorkspaceRelPath(attachment.path);
    const name = keepNames ? { name: attachment.name } : {};
    return localPath ? [{ mimeType: attachment.mimeType, path: localPath, ...name }] : [];
  });
  return resolved.length > 0 ? resolved : undefined;
}

/** Test hook: drop all per-channel injection state. */
export const _test = {
  reset(): void { resetInjectionLedger(); },
};
