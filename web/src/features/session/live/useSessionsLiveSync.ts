import { useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import { useLiveConnection, useLiveEvents } from '@/features/live/LiveEventsProvider';
import { contextUsageFromLivePayload } from '@/features/session/composer/context-usage';
import { todoSnapshotFromLivePayload } from '@/features/session/rail/todo-vm';
import {
  invalidateSessionLists, patchSessionRows, removeSessionRows, throttle, type Throttled,
} from '@/features/projects/session-list-refresh';

/**
 * App-wide session-list live sync, mounted once per chrome (`SessionsLiveSync` in ShellProviders).
 * Listens UNSCOPED on the shared stream — every session's dot, context meter and task list in the
 * rail, the phone list and the open chat's header come from these rows.
 *
 * An event that carries its new value is written into the cached rows; one that does not (a turn
 * edge moves lastUsedAt, turn count, cost and unread; an interaction moves the amber dot) refreshes
 * the lists, at most once per LIST_REFRESH_MS however many sessions are busy.
 */
const RAIL_EVENTS = [
  'session.status', 'session.interaction', 'session.context-usage', 'session.context-compacted',
  'session.todos', 'session.deleted', 'project.deleted', 'projects.changed',
];

const LIST_REFRESH_MS = 2_000;

interface ListActions {
  patch: (sessionId: string, patch: Partial<SessionInfo>) => void;
  remove: (sessionIds: ReadonlySet<string>) => void;
  refresh: Throttled;
}

type Payload = Record<string, unknown>;

function sessionIdOf(p: Payload): string | null {
  return typeof p.sessionId === 'string' ? p.sessionId : null;
}

/** Patch the event's session with `fields`, when the event parsed. */
function patchFrom(p: Payload, act: ListActions, fields: Partial<SessionInfo> | null): void {
  const sessionId = sessionIdOf(p);
  if (sessionId && fields) act.patch(sessionId, fields);
}

function compactedUsage(p: Payload): Partial<SessionInfo> | null {
  if (p.contextUsage === null) return { contextUsage: null };
  const usage = contextUsageFromLivePayload(p.contextUsage);
  return usage ? { contextUsage: usage } : null;
}

const HANDLERS: Record<string, (p: Payload, act: ListActions) => void> = {
  'session.context-usage': (p, act) => {
    const usage = contextUsageFromLivePayload(p);
    patchFrom(p, act, usage ? { contextUsage: usage } : null);
  },
  'session.context-compacted': (p, act) => patchFrom(p, act, compactedUsage(p)),
  'session.todos': (p, act) => {
    const todos = todoSnapshotFromLivePayload(p);
    patchFrom(p, act, todos ? { todos } : null);
  },
  'session.status': (p, act) => {
    patchFrom(p, act, { running: !!p.running, backgroundRunning: !!p.running && !!p.backgroundRunning });
    act.refresh();
  },
  'session.interaction': (_p, act) => act.refresh(),
  'session.deleted': (p, act) => {
    if (Array.isArray(p.sessionIds)) act.remove(new Set(p.sessionIds.filter((id): id is string => typeof id === 'string')));
  },
  'project.deleted': (_p, act) => act.refresh(),
};

export function useSessionsLiveSync(): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const actions = useMemo<ListActions>(() => ({
    patch: (sessionId, fields) => patchSessionRows(queryClient, trpc, sessionId, (row) => ({ ...row, ...fields })),
    remove: (sessionIds) => removeSessionRows(queryClient, trpc, sessionIds),
    refresh: throttle(() => { void invalidateSessionLists(queryClient, trpc); }, LIST_REFRESH_MS),
  }), [queryClient, trpc]);
  useEffect(() => () => actions.refresh.cancel(), [actions]);

  // Events lost while the stream was down are gone for good: take a fresh snapshot.
  const { reconnectEpoch } = useLiveConnection();
  useEffect(() => {
    if (reconnectEpoch > 0) void invalidateSessionLists(queryClient, trpc);
  }, [reconnectEpoch, queryClient, trpc]);

  useLiveEvents(RAIL_EVENTS, (event) => {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload as Payload : {};
    HANDLERS[event.type]?.(payload, actions);
    if (event.type === 'project.deleted' || event.type === 'projects.changed') {
      void queryClient.invalidateQueries(trpc.projects.list.queryFilter());
    }
  });
}

/** Renders nothing; keeps every cached session list of the chrome it is mounted in current. */
export function SessionsLiveSync(): null {
  useSessionsLiveSync();
  return null;
}
