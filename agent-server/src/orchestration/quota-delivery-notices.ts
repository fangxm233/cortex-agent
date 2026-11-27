import { AsyncMutex } from '@core/async-mutex.js';
import { t } from '@core/i18n.js';
import type { NoticeAction } from '@core/types/agent-types.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import type { DeferredDeliveryBatch, DeferredDeliveryTarget } from '@store/deferred-delivery-repo.js';
import { publishSessionMessage } from './session-events.js';

const notices = new AsyncMutex();

export async function publishQuotaPause(target: DeferredDeliveryTarget, reason: 'hard' | 'soft'): Promise<void> {
  await publishOnce(target, { kind: 'quota-paused', reason }, false);
}

export async function publishDeliveryUncertain(batch: DeferredDeliveryBatch): Promise<void> {
  await publishOnce(batch.target, { kind: 'delivery-uncertain', batchId: batch.id }, true);
}

async function publishOnce(target: DeferredDeliveryTarget, action: NoticeAction, anywhere: boolean): Promise<void> {
  await notices.run(async () => {
    const history = await conversationHistory.getHistory(target.sessionId, { includeToolDebug: false });
    const events = history?.events ?? [];
    const compare = anywhere ? events : events.slice(-1);
    if (compare.some(event => JSON.stringify(event.noticeAction) === JSON.stringify(action))) return;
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
