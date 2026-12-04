import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { trpcErrorCode, useTRPC, useTRPCClient } from '@/lib/trpc';
import {
  addToWindow, hasSession, isProjectLoaded, projectDepth, reconcileWindow, SESSION_WINDOW_PER_PROJECT,
  type SessionWindowCache, type WindowAsk,
} from './session-window-cache';

type SessionOrigin = 'direct' | 'scheduled';
type TrpcClient = ReturnType<typeof useTRPCClient>;
type Trpc = ReturnType<typeof useTRPC>;

/** Live events keep the window current; this only bounds how stale a refocus may find it. */
const WINDOW_STALE_MS = 30_000;

export function filterProjectSessions(
  sessions: SessionInfo[],
  projectId: string | null,
): SessionInfo[] {
  if (!projectId) return sessions;
  return sessions.filter((session) => session.projectId === projectId);
}

export function sessionWindowKey(trpc: Trpc): QueryKey {
  return trpc.sessions.window.queryKey({});
}

/** A server without `sessions.window` answers with the whole list, which is then all loaded. */
async function requestWindow(client: TrpcClient, ask: WindowAsk): Promise<SessionWindowCache> {
  try {
    const window = await client.sessions.window.query({ perProject: SESSION_WINDOW_PER_PROJECT, ...ask });
    return { ...window, ...ask, complete: false };
  } catch (error) {
    if (trpcErrorCode(error) !== 'NOT_FOUND') throw error;
    const [direct, scheduled] = await Promise.all([
      client.sessions.list.query({ origin: 'direct' }),
      client.sessions.list.query({ origin: 'scheduled' }),
    ]);
    return { direct, scheduled, counts: {}, ...ask, complete: true };
  }
}

async function fetchWindow(client: TrpcClient, queryClient: QueryClient, key: QueryKey): Promise<SessionWindowCache> {
  const asked = queryClient.getQueryData<SessionWindowCache>(key);
  const fresh = await requestWindow(client, {
    fullProjects: asked?.fullProjects ?? [], include: asked?.include ?? [], depth: asked?.depth ?? {},
  });
  return reconcileWindow(fresh, queryClient.getQueryData<SessionWindowCache>(key));
}

function useWindowOptions() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const queryKey = sessionWindowKey(trpc);
    return {
      queryKey,
      queryFn: () => fetchWindow(client, queryClient, queryKey),
      staleTime: WINDOW_STALE_MS,
      refetchOnMount: false,
    };
  }, [trpc, client, queryClient]);
}

const selectDirect = (cache: SessionWindowCache) => cache.direct;
const selectScheduled = (cache: SessionWindowCache) => cache.scheduled;

/** The cached window itself: rows, per-project counts and what is loaded whole. */
export function useSessionWindow() {
  return useQuery<SessionWindowCache>(useWindowOptions());
}

/** Every LOADED session of one origin: each project's first rows plus everything that needs
 *  attention, expanded projects and opened sessions (`ensureProject` / `ensureSession`). */
export function useAllSessions(origin: SessionOrigin) {
  return useQuery({ ...useWindowOptions(), select: origin === 'direct' ? selectDirect : selectScheduled });
}

export function useProjectSessions(projectId: string | null, origin: SessionOrigin) {
  const select = useCallback(
    (cache: SessionWindowCache) => filterProjectSessions(origin === 'direct' ? cache.direct : cache.scheduled, projectId),
    [projectId, origin],
  );
  return useQuery({ ...useWindowOptions(), select });
}

/** A row the client already holds: in the window, or in a search answer. */
function knownRow(queryClient: QueryClient, trpc: Trpc, sessionId: string): SessionInfo | null {
  for (const [, rows] of queryClient.getQueriesData<SessionInfo[]>(trpc.sessions.search.queryFilter())) {
    const hit = rows?.find((s) => s.sessionId === sessionId);
    if (hit) return hit;
  }
  return null;
}

export interface SessionLoaders {
  /** Load a project whole (the rail's "show all", the phone's list footer). */
  ensureProject: (projectId: string) => Promise<void>;
  /** Keep a session loaded from now on. Null when it is in the cache already (merged synchronously);
   *  otherwise the fetch, settled once the row is in (or known not to exist). */
  ensureSession: (sessionId: string) => Promise<void> | null;
  /** Load a project's next page of sessions (the phone list reaching its end). One at a time per project. */
  loadMore: (projectId: string) => Promise<void>;
}

/** Projects whose next page is being fetched. */
const pagesInFlight = new Set<string>();

export function useSessionLoaders(): SessionLoaders {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  return useMemo(() => {
    const key = sessionWindowKey(trpc);
    const current = () => queryClient.getQueryData<SessionWindowCache>(key);
    const update = (rows: SessionInfo[], ask: Partial<WindowAsk>) =>
      queryClient.setQueryData<SessionWindowCache>(key, (prev) => (prev ? addToWindow(prev, rows, ask) : prev));
    const ensureProject = async (projectId: string): Promise<void> => {
      const cache = current();
      if (!cache || isProjectLoaded(cache, projectId)) return;
      update(await client.sessions.list.query({ origin: 'direct', projectId }), { fullProjects: [projectId] });
    };
    /** Merge a row the client already holds; false when it holds none. */
    const adoptKnown = (sessionId: string): boolean => {
      const cache = current();
      if (!cache) return false;
      const row = hasSession(cache, sessionId) ? null : knownRow(queryClient, trpc, sessionId);
      if (!row && !hasSession(cache, sessionId)) return false;
      update(row ? [row] : [], { include: [sessionId] });
      return true;
    };
    const fetchSession = async (sessionId: string): Promise<void> => {
      await queryClient.ensureQueryData({ queryKey: key, queryFn: () => fetchWindow(client, queryClient, key) });
      if (adoptKnown(sessionId)) return;
      const row = await client.sessions.get.query({ sessionId });
      if (row) update([row], { include: [sessionId] });
    };
    const ensureSession = (sessionId: string): Promise<void> | null =>
      (adoptKnown(sessionId) ? null : fetchSession(sessionId).catch(() => {}));
    const loadMore = async (projectId: string): Promise<void> => {
      const cache = current();
      if (!cache || isProjectLoaded(cache, projectId) || pagesInFlight.has(projectId)) return;
      const rows = projectDepth(cache, projectId) + SESSION_WINDOW_PER_PROJECT;
      pagesInFlight.add(projectId);
      try {
        const page = await client.sessions.window.query({ perProject: rows, projectId });
        update(page.direct, { depth: { [projectId]: rows } });
      } finally {
        pagesInFlight.delete(projectId);
      }
    };
    return { ensureProject, ensureSession, loadMore };
  }, [trpc, client, queryClient]);
}
