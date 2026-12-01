import { AsyncMutex } from '@core/async-mutex.js';
import { t } from '@core/i18n.js';
import type { NoticeAction, QuotaNoticeWindow } from '@core/types/agent-types.js';
import type { QuotaPause } from '@domain/costs/quota-admission.js';
import { quotaGateAccounts } from '@domain/costs/quota-gate.js';
import { sameWindowIdentity } from '@domain/costs/quota-policy.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import { publishSessionMessage } from './session-events.js';

const notices = new AsyncMutex();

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
