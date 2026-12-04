import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SessionInfo, SessionWindowCounts } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import { useSessionLoaders, useSessionWindow } from '@/features/projects/useProjectSessions';

// The rail's sessions. Each project folder holds its first rows plus everything that needs
// attention (the server's window); the server's counts size the "show all" link, which loads the
// whole project. A filter also asks the server, so an old session the window does not hold can
// still be found: its hits join the loaded rows while the filter is on.

const SEARCH_DEBOUNCE_MS = 200;
const SEARCH_LIMIT = 200;
const EMPTY: SessionInfo[] = [];

function useDebounced(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function withHits(loaded: SessionInfo[], hits: SessionInfo[] | undefined): SessionInfo[] {
  if (!hits?.length) return loaded;
  const known = new Set(loaded.map((s) => s.sessionId));
  const extra = hits.filter((s) => !known.has(s.sessionId));
  return extra.length ? [...loaded, ...extra] : loaded;
}

export interface RailSessions {
  directSessions: SessionInfo[];
  scheduledSessions: SessionInfo[];
  /** Counts for the projects held only in part, by project id. */
  partialCounts: Readonly<Record<string, SessionWindowCounts>>;
  /** Load a project whole for its "show all". */
  loadProject: (projectId: string) => void;
}

export function useRailSessions(filter: string): RailSessions {
  const trpc = useTRPC();
  const window = useSessionWindow().data;
  const { ensureProject } = useSessionLoaders();
  const query = useDebounced(filter.trim(), SEARCH_DEBOUNCE_MS);
  const search = useQuery({
    ...trpc.sessions.search.queryOptions({ query, origin: 'direct', limit: SEARCH_LIMIT }),
    enabled: query.length > 0, retry: false, placeholderData: keepPreviousData,
  });
  const hits = filter.trim() && query ? search.data : undefined;
  const directSessions = useMemo(() => withHits(window?.direct ?? EMPTY, hits), [window?.direct, hits]);
  const counts = window?.counts;
  const fullProjects = window?.fullProjects;
  const complete = window?.complete;
  const partialCounts = useMemo(() => {
    if (!counts || !fullProjects || complete) return {};
    return Object.fromEntries(Object.entries(counts).filter(([id]) => !fullProjects.includes(id)));
  }, [counts, fullProjects, complete]);
  return {
    directSessions,
    scheduledSessions: window?.scheduled ?? EMPTY,
    partialCounts,
    loadProject: (projectId) => { void ensureProject(projectId); },
  };
}
