import type { PlatformAdapter, MessageRef } from '@platform/index.js';
import { AsyncMutex } from '@core/async-mutex.js';
import { Icons } from '@core/icons.js';
import { getLocale, t } from '@core/i18n.js';
import { createLogger } from '@core/log.js';
import { getSettings } from '@core/settings.js';
import type { NoticeAction, QuotaNoticeWindow } from '@core/types/agent-types.js';
import type { QuotaPause } from '@domain/costs/quota-admission.js';
import { quotaGateAccounts } from '@domain/costs/quota-gate.js';
import { sameWindowIdentity } from '@domain/costs/quota-policy.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import { publishSessionMessage } from './session-events.js';

const notices = new AsyncMutex();
const log = createLogger('quota-delivery-notices');

function noticeWindow(pause: QuotaPause): QuotaNoticeWindow | undefined {
  const named = [...pause.windows].sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity))[0];
  if (!named) return undefined;
  const account = quotaGateAccounts().find(item => item.provider === pause.provider && item.route === pause.route);
  const window = account?.windows.find(item => sameWindowIdentity(named.type, named.label, item));
  const stopping = window?.state === 'stopping';
  return {
    type: named.type, ...(named.label ? { label: named.label } : {}),
    utilization: pause.kind === 'hard' ? 1 : window?.utilization ?? null,
    threshold: pause.kind === 'hard' ? null : (stopping ? window?.stopAt : window?.pauseAt) ?? null,
    resetsAt: named.resetsAt ?? window?.resetsAt ?? null,
  };
}

/** Names the account and window that paused the session; written once per pause, not per reading. */
export async function publishQuotaPause(target: DeferredDeliveryTarget, pause: QuotaPause): Promise<void> {
  const window = noticeWindow(pause);
  await publishOnce(target, {
    kind: 'quota-paused', reason: pause.kind, provider: pause.provider, route: pause.route, ...(window ? { window } : {}),
  }, false);
}

/** Two quota notices are the same pause when they name the same account and window. */
function sameNotice(a: NoticeAction | undefined, b: NoticeAction): boolean {
  if (a?.kind !== 'quota-paused' || b.kind !== 'quota-paused') return JSON.stringify(a) === JSON.stringify(b);
  const identity = (action: Extract<NoticeAction, { kind: 'quota-paused' }>) =>
    JSON.stringify([action.reason, action.provider, action.route, action.window?.type, action.window?.label]);
  return identity(a) === identity(b);
}

export async function publishDeliveryUncertain(batch: DeferredDeliveryBatch): Promise<void> {
  await publishOnce(batch.target, { kind: 'delivery-uncertain', batchId: batch.id }, true);
}

async function publishOnce(target: DeferredDeliveryTarget, action: NoticeAction, anywhere: boolean): Promise<void> {
  await notices.run(async () => {
    const history = await conversationHistory.getHistory(target.sessionId, { includeToolDebug: false });
    const events = history?.events ?? [];
    const compare = anywhere ? events : events.slice(-1);
    if (compare.some(event => sameNotice(event.noticeAction, action))) return;
    const text = action.kind === 'delivery-uncertain'
      ? t('notify.deliveryUncertain', { batchId: action.batchId })
      : t(action.kind === 'quota-paused' && action.reason === 'hard' ? 'notify.quotaPausedHard' : 'notify.quotaPausedSoft');
    const ts = new Date().toISOString();
    await conversationHistory.appendAssistant(target.sessionId, {
      text, ts, noticeLevel: 'warning', noticeAction: action,
    });
    publishSessionMessage({
      sessionId: target.sessionId, channel: target.channel, role: 'assistant',
      text, ts, noticeLevel: 'warning', noticeAction: action,
    });
  });
}

// --- Chat platforms (Slack, Feishu, …) ---
// The web chat shows a held message as an unsent row with its own notice. A chat platform shows
// nothing unless told, so a held message gets a reply there and the queued mark.

/** A web conversation has its own unsent row and notice; every other surface is told here. */
export function isWebChannel(channel: string): boolean {
  return channel.startsWith('web:');
}

/** When every window of the pause has reset, in epoch seconds; null when one gave no reset. */
export function pauseResetsAt(pause: QuotaPause): number | null {
  if (pause.windows.length === 0 || pause.windows.some(window => window.resetsAt == null)) return null;
  return Math.max(...pause.windows.map(window => window.resetsAt!));
}

function formatResetAt(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en-GB', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function platformHoldText(pause: QuotaPause | null, autoResend: boolean): string {
  if (!autoResend) return t('notify.platformHeldManual');
  const at = pause ? pauseResetsAt(pause) : null;
  return at ? t('notify.platformHeldUntil', { at: formatResetAt(at) }) : t('notify.platformHeld');
}

/** The last pause each channel was told about: one notice per pause, not one per message. */
const toldChannels = new Map<string, string>();

function pauseIdentity(pause: QuotaPause | null): string {
  return JSON.stringify(pause ? [pause.kind, pause.provider, pause.route, pauseResetsAt(pause)] : null);
}

/** Forget what a channel was told, once its held input went out. */
export function forgetPlatformHoldNotice(channel: string): void {
  toldChannels.delete(channel);
}

/**
 * A person's message on a chat platform was held by the quota gate: mark it queued and, once per
 * pause, reply in its thread saying so, with the reset time when the provider gave one. Best
 * effort: a platform failure is logged and the message stays held.
 */
export async function notifyPlatformHold(p: {
  adapter: PlatformAdapter; channel: string; sessionId: string; message: MessageRef;
  threadAnchorId: string | null; pause: QuotaPause | null;
}): Promise<void> {
  if (isWebChannel(p.channel)) return;
  await Promise.resolve().then(() => p.adapter.markQueued(p.message)).catch((e) => log.warn(`Marking a held message on ${p.channel} failed: ${String(e)}`));
  const identity = pauseIdentity(p.pause);
  if (toldChannels.get(p.channel) === identity) return;
  toldChannels.set(p.channel, identity);
  const text = `${Icons.warning} ${platformHoldText(p.pause, getSettings().autoResume)}`;
  await Promise.resolve().then(() => p.adapter.postMessage(
    { type: 'interactive-reply', conduit: p.channel, sessionId: p.sessionId },
    { text },
    p.threadAnchorId ? { threadId: p.threadAnchorId } : undefined,
  )).catch((e) => {
    toldChannels.delete(p.channel);
    log.warn(`Posting the quota hold notice on ${p.channel} failed: ${String(e)}`);
  });
}

/** Test helper. */
export function _resetPlatformHoldNoticesForTests(): void {
  toldChannels.clear();
}
