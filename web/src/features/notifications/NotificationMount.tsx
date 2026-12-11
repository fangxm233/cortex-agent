import { useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useToast } from '@/design';
import { useVocabOptional } from '@/i18n';
import { useAgendaModal } from '@/features/agenda/useAgendaModal';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { useNotificationFeed } from './useNotificationFeed';
import { notificationToast } from './publish-notification';
import { notificationForeground } from './local-notification-state';
import { useLocalNotificationDelivery, type NotificationSession } from './useLocalNotificationDelivery';
import type { NotificationItem } from './notification-vm';
import { reminderToast, useAgendaReminderFeed } from './useAgendaReminderFeed';

function useSessionNavigation() {
  const navigate = useNavigate();
  const { setSelectedSession } = useSelectedSession();
  const { setCurrentProject } = useCurrentProject();
  return useCallback((session: NotificationSession | null) => {
    if (session?.projectId) setCurrentProject(session.projectId);
    if (session) setSelectedSession(session.sessionId);
    navigate('/workbench');
  }, [navigate, setCurrentProject, setSelectedSession]);
}

function useSessionOpen() {
  const location = useLocation();
  const { selectedSessionId } = useSelectedSession();
  const current = useRef({ pathname: location.pathname, selectedSessionId });
  current.current = { pathname: location.pathname, selectedSessionId };
  return useCallback((sessionId: string) => notificationForeground()
    && current.current.pathname.startsWith('/workbench') && current.current.selectedSessionId === sessionId, []);
}

/** Reminder bubbles open the agenda on their item. */
function useReminderPublish(openAgenda: ReturnType<typeof useAgendaModal>['open']) {
  const { toast } = useToast();
  const L = useVocabOptional();
  return useCallback((item: NotificationItem) => {
    const view = () => openAgenda(item.agenda ? { itemId: item.agenda.itemId, occurrence: item.agenda.occurrence } : undefined);
    toast(reminderToast(item, view, L));
  }, [openAgenda, toast, L]);
}

/** Foreground uses the shared bubble queue; background uses one OS adapter. */
export function NotificationMount() {
  const { toast } = useToast();
  const navigate = useSessionNavigation();
  const isSessionOpen = useSessionOpen();
  const agenda = useAgendaModal();
  const externalDelivery = useLocalNotificationDelivery(navigate, agenda.open);
  const publish = useCallback((item: NotificationItem) => {
    const activate = item.sessionId ? () => navigate(item) : undefined;
    toast(notificationToast(item, activate));
  }, [navigate, toast]);
  useNotificationFeed({ isSessionOpen, publish, externalDelivery });
  useAgendaReminderFeed({ externalDelivery, publish: useReminderPublish(agenda.open) });
  return null;
}
