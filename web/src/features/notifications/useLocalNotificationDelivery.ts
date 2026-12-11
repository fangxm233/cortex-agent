import { useCallback, useEffect, useRef } from 'react';
import { useVocabOptional } from '@/i18n';
import { isDesktopShell } from '@/lib/desktop-config';
import { useTRPCClient } from '@/lib/trpc';
import type { DesktopNotificationTarget } from '@/lib/native-bridge';
import { createBrowserNotifications } from './browser-notifications';
import { listenDesktopNotificationActions, sendDesktopNotification } from './desktop-notifications';
import { localNotificationsEnabled, notificationForeground } from './local-notification-state';
import { osNotificationSpec } from './os-notify';
import type { NotificationItem } from './notification-vm';

export interface NotificationSession { sessionId: string; projectId: string | null }
type NavigateSession = (session: NotificationSession | null) => void;
/** Opens the agenda on one item (an agenda reminder's click). */
export type OpenAgendaItem = (focus: { itemId: string; occurrence?: string }) => void;
type Target = DesktopNotificationTarget;
type Route = (target: Target, current: () => boolean) => Promise<boolean>;

function validTarget(id: string): boolean {
  if (!id.trim() || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)) return false;
  try { encodeURIComponent(id); return true; } catch { return false; }
}

function useSessionRoute(navigate: NavigateSession, openAgenda?: OpenAgendaItem): Route {
  const client = useTRPCClient();
  return useCallback(async (target, current) => {
    if (!current()) return false;
    if (target.agendaItemId && validTarget(target.agendaItemId)) {
      openAgenda?.({ itemId: target.agendaItemId, occurrence: target.agendaOccurrence });
      return true;
    }
    if (!target.sessionId) return true; // System notices only restore/focus the window.
    const id = target.sessionId;
    const session = validTarget(id) ? await client.sessions.get.query({ sessionId: id }).catch(() => null) : null;
    if (!current()) return false;
    navigate(session?.origin === 'direct' ? session : null);
    return true;
  }, [client, navigate, openAgenda]);
}

function useAdapters(route: Route) {
  const browser = useRef<ReturnType<typeof createBrowserNotifications> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let off = () => {};
    browser.current = createBrowserNotifications();
    if (isDesktopShell()) {
      void listenDesktopNotificationActions(route, controller.signal).then((cleanup) => {
        if (controller.signal.aborted) cleanup();
        else off = cleanup;
      });
    }
    return () => { controller.abort(); off(); browser.current?.dispose(); browser.current = null; };
  }, [route]);
  return browser;
}

function routingData(item: NotificationItem): Target {
  return {
    sessionId: item.sessionId || undefined, projectId: item.projectId ?? undefined,
    agendaItemId: item.agenda?.itemId, agendaOccurrence: item.agenda?.occurrence,
  };
}

export function useLocalNotificationDelivery(navigate: NavigateSession, openAgenda?: OpenAgendaItem) {
  const route = useSessionRoute(navigate, openAgenda);
  const browser = useAdapters(route);
  const openAction = useVocabOptional().notificationOpenAction;
  return useCallback(async (item: NotificationItem): Promise<boolean> => {
    if (!localNotificationsEnabled() || notificationForeground()) return false;
    const spec = osNotificationSpec(item);
    const data = routingData(item);
    if (isDesktopShell()) return sendDesktopNotification(spec, data, openAction);
    return browser.current?.send(spec, async (current) => { await route(data, current); }) ?? false;
  }, [browser, route, openAction]);
}
