import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { useVocabOptional, type Vocab } from '@/i18n';
import { isMobileShell } from '@/lib/desktop-config';
import { shortSessionId } from '@/features/session/metadata/short-session-id';
import { useAllSessions } from '@/features/projects/useProjectSessions';
import { buildNotification, buildSystemNotice, type NotificationItem } from './notification-vm';
import { useDmNotifications, type DmAssistantMessage } from './useDmNotifications';
import { useSystemNotices, type SystemNoticeMessage } from './useSystemNotices';

interface DirectEntry {
  label: string | null;
  projectId: string | null;
  /** A team worker (active or not): its turns reach the user through the lead, never on their own. */
  silent: boolean;
  awaitingInput: boolean;
}

interface DirectLookup {
  map: Map<string, DirectEntry>;
  refresh: () => Promise<Map<string, DirectEntry> | null>;
}

/** The latest assistant message of a session's turn (newest wins); flushed as ONE toast at turn end. */
interface BufferedTurnMessage {
  text: string;
  ts: string;
}

type DirectSession = Pick<SessionInfo, 'sessionId' | 'label' | 'projectId' | 'teamLeadId' | 'awaitingInput'>;
type Deliver = (item: NotificationItem) => void;
type NextId = (prefix: 'dmn' | 'sysn') => string;

export interface UseNotificationFeedOptions {
  isSessionOpen: (sessionId: string) => boolean;
  /** In-app sink for an item that was not delivered externally — pushes onto the shared bubble
   *  queue (design/Toast). The feed owns no list of its own; one queue renders every bubble. */
  publish: (item: NotificationItem) => void;
  externalDelivery?: (item: NotificationItem) => Promise<boolean>;
}

function toDirectMap(sessions: readonly DirectSession[] | undefined): Map<string, DirectEntry> {
  const map = new Map<string, DirectEntry>();
  for (const session of sessions ?? []) {
    map.set(session.sessionId, {
      label: session.label ?? shortSessionId(session.sessionId),
      projectId: session.projectId,
      silent: !!session.teamLeadId,
      awaitingInput: !!session.awaitingInput,
    });
  }
  return map;
}

/** The loaded direct sessions. A session that just ended a turn is among them: it is the most
 *  recent of its project, and was live a moment ago. */
function useDirectLookup(): DirectLookup {
  const query = useAllSessions('direct');
  const map = useMemo(() => toDirectMap(query.data), [query.data]);
  const refresh = useCallback(async () => {
    const result = await query.refetch();
    return result.isError ? null : toDirectMap(result.data);
  }, [query.refetch]);
  return { map, refresh };
}

function useMountedRef(): React.MutableRefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

function useDelivery(
  publish: UseNotificationFeedOptions['publish'],
  externalDelivery: UseNotificationFeedOptions['externalDelivery'],
): Deliver {
  const mounted = useMountedRef();
  const publishRef = useRef(publish);
  publishRef.current = publish;
  return useCallback((item: NotificationItem) => {
    void (async () => {
      try {
        if (externalDelivery && await externalDelivery(item)) return;
      } catch {
        // External delivery is best-effort; rejection takes the same in-app fallback as false.
      }
      if (mounted.current) publishRef.current(item);
    })();
  }, [externalDelivery, mounted]);
}

interface DmConsumption {
  consumed: boolean;
  item: NotificationItem | null;
}

function consumeDmTurn(
  buffer: Map<string, BufferedTurnMessage>, directMap: Map<string, DirectEntry>,
  isSessionOpen: (sessionId: string) => boolean, nextId: NextId, sessionId: string, L: Vocab,
): DmConsumption {
  if (!buffer.has(sessionId)) return { consumed: true, item: null };
  if (isSessionOpen(sessionId)) {
    buffer.delete(sessionId);
    return { consumed: true, item: null };
  }
  const entry = directMap.get(sessionId);
  if (!entry) return { consumed: false, item: null };
  const message = buffer.get(sessionId)!;
  buffer.delete(sessionId);
  if (entry.silent) return { consumed: true, item: null };
  return { consumed: true, item: buildNotification({
    id: nextId('dmn'), sessionId, sessionLabel: entry.label,
    projectId: entry.projectId, text: message.text, ts: message.ts, L,
  }) };
}

function useDmFeed(lookup: DirectLookup, isSessionOpen: (sessionId: string) => boolean,
  nextId: NextId, deliver: Deliver): void {
  const buffer = useRef<Map<string, BufferedTurnMessage>>(new Map());
  const pendingEnds = useRef(new Set<string>());
  const L = useVocabOptional();
  const flush = useCallback((sessionId: string, map = lookup.map) => {
    const result = consumeDmTurn(buffer.current, map, isSessionOpen, nextId, sessionId, L);
    if (!result.consumed) return false;
    pendingEnds.current.delete(sessionId);
    if (result.item) deliver(result.item);
    return true;
  }, [deliver, isSessionOpen, L, lookup.map, nextId]);
  const onMessage = useCallback((message: DmAssistantMessage) => {
    buffer.current.set(message.sessionId, {
      text: message.text, ts: message.ts ?? new Date().toISOString(),
    });
  }, []);
  const onTurnEnd = useCallback((sessionId: string) => {
    if (!buffer.current.has(sessionId) || flush(sessionId)) return;
    pendingEnds.current.add(sessionId);
    void lookup.refresh().then((map) => {
      if (!map || flush(sessionId, map)) return;
      buffer.current.delete(sessionId);
      pendingEnds.current.delete(sessionId);
    }).catch(() => undefined);
  }, [flush, lookup]);
  useEffect(() => { pendingEnds.current.forEach((sessionId) => { flush(sessionId); }); }, [flush]);
  useDmNotifications({ onMessage, onTurnEnd });
}

function useAwaitingFeed(map: Map<string, DirectEntry>, isSessionOpen: (id: string) => boolean,
  nextId: NextId, deliver: Deliver): void {
  const previous = useRef(new Map<string, DirectEntry>());
  const L = useVocabOptional();
  useEffect(() => {
    const before = previous.current;
    previous.current = map;
    if (isMobileShell()) return;
    for (const [sessionId, entry] of map) {
      if (!entry.awaitingInput || before.get(sessionId)?.awaitingInput !== false) continue;
      if (entry.silent || isSessionOpen(sessionId)) continue;
      deliver({ ...buildNotification({
        id: nextId('dmn'), sessionId, sessionLabel: entry.label, projectId: entry.projectId,
        text: L.notifAwaitingInput, ts: new Date().toISOString(), L,
      }), level: 'warning' });
    }
  }, [map, isSessionOpen, nextId, deliver, L]);
}

function useNoticeFeed(nextId: NextId, deliver: Deliver): void {
  const L = useVocabOptional();
  const onNotice = useCallback((message: SystemNoticeMessage) => {
    deliver(buildSystemNotice({
      id: nextId('sysn'),
      level: message.level,
      text: message.text,
      title: message.title ?? undefined,
      ts: message.ts ?? undefined,
      L,
    }));
  }, [deliver, L, nextId]);
  useSystemNotices(onNotice);
}

export function useNotificationFeed({
  isSessionOpen,
  publish,
  externalDelivery,
}: UseNotificationFeedOptions): void {
  const counter = useRef(0);
  const directLookup = useDirectLookup();
  const deliver = useDelivery(publish, externalDelivery);
  const nextId = useCallback<NextId>((prefix) => `${prefix}-${counter.current++}`, []);
  useDmFeed(directLookup, isSessionOpen, nextId, deliver);
  useAwaitingFeed(directLookup.map, isSessionOpen, nextId, deliver);
  useNoticeFeed(nextId, deliver);
}
