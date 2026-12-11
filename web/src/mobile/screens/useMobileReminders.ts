import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useToast } from '@/design';
import { useVocabOptional } from '@/i18n';
import { reminderToast, useAgendaReminderFeed } from '@/features/notifications/useAgendaReminderFeed';
import type { NotificationItem } from '@/features/notifications/notification-vm';
import { agendaItemPath } from './m-notification-routing';

/** Reminders on the phone: banner in view, OS notification out of view; both open the agenda item. */
export function useMobileReminders(externalDelivery?: (item: NotificationItem) => Promise<boolean>): void {
  const navigate = useNavigate();
  const { toast } = useToast();
  const L = useVocabOptional();
  const publish = useCallback((item: NotificationItem) => {
    const view = () => navigate(item.agenda ? agendaItemPath(item.agenda.itemId, item.agenda.occurrence) : '/m/agenda');
    toast(reminderToast(item, view, L));
  }, [navigate, toast, L]);
  useAgendaReminderFeed({ externalDelivery, publish });
}

