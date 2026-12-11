import { useCallback, useMemo, useRef } from 'react';
import type { ToastInput } from '@/design';
import { useLangOptional, useVocabOptional, type Vocab } from '@/i18n';
import { deviceTimeZone } from '@/lib/zoned-time';
import type { AgendaReminderFired } from '@/features/agenda/agenda-types';
import { reminderMessage } from '@/features/agenda/agenda-reminder-vm';
import { useAgendaReminders } from '@/features/agenda/useAgendaReminders';
import type { NotificationItem } from './notification-vm';

// Agenda reminders into the shared notification paths: the chrome's external route first (an OS
// notification while the app is in the background), else a bubble that stays until dismissed.

export function reminderItem(fired: AgendaReminderFired, displayZone: string, L: Vocab, lang: 'en' | 'zh'): NotificationItem {
  const message = reminderMessage(fired, displayZone, L, lang);
  return {
    id: fired.id, level: 'info', title: message.title, meta: message.body, ts: new Date(fired.firedAt).toISOString(),
    sessionId: '', projectId: fired.projectId ?? null, agenda: { itemId: fired.itemId, occurrence: fired.occurrence },
  };
}

/** A reminder bubble: resident until dismissed, with a View action that opens the item. */
export function reminderToast(item: NotificationItem, onView: () => void, L: Vocab): ToastInput {
  return {
    title: item.title, description: item.meta, level: 'info', ts: item.ts, duration: Infinity,
    dedupeKey: item.id, onActivate: onView, actions: [{ label: L.agView, onClick: onView }],
  };
}

export interface AgendaReminderFeedOptions {
  /** Delivers outside the page (OS notification); resolves false to fall back to the bubble. */
  externalDelivery?: (item: NotificationItem) => Promise<boolean>;
  publish: (item: NotificationItem) => void;
}

export function useAgendaReminderFeed({ externalDelivery, publish }: AgendaReminderFeedOptions): void {
  const L = useVocabOptional();
  const lang = useLangOptional();
  const zone = useMemo(deviceTimeZone, []);
  const sinks = useRef({ externalDelivery, publish });
  sinks.current = { externalDelivery, publish };
  const onReminder = useCallback((fired: AgendaReminderFired) => {
    const item = reminderItem(fired, zone, L, lang);
    void (async () => {
      try {
        if (sinks.current.externalDelivery && await sinks.current.externalDelivery(item)) return;
      } catch {
        // Best-effort, like every external delivery: fall back to the bubble.
      }
      sinks.current.publish(item);
    })();
  }, [zone, L, lang]);
  useAgendaReminders(onReminder);
}
