import type { QueryClient } from '@tanstack/react-query';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import type { useTRPC } from '@/lib/trpc';
import {
  patchWindowRow, removeFromWindow, type SessionWindowCache,
} from './session-window-cache';

// Keeping the cached session lists current. A live event that carries the new value (context use,
// task list, running state, deletion) is written into the cached rows directly; one that does not
// asks for a refresh, which callers driven by events rate-limit (`throttle`). Covers every cache a
// session row lives in: the window, the narrow `sessions.list` answers (a board's sessions), single
// rows (`sessions.get`) and search answers.

type Trpc = ReturnType<typeof useTRPC>;

/** Refetch every session list now. Search answers are left alone: a running dot there may lag. */
export async function invalidateSessionLists(queryClient: QueryClient, trpc: Trpc): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries(trpc.sessions.window.queryFilter()),
    queryClient.invalidateQueries(trpc.sessions.list.queryFilter()),
    queryClient.invalidateQueries(trpc.sessions.get.queryFilter()),
  ]);
}

/** `rows` with `patch` applied to one session; the same array when it is not there. */
function patchRows(rows: SessionInfo[] | undefined, sessionId: string, patch: (row: SessionInfo) => SessionInfo) {
  if (!rows?.some((s) => s.sessionId === sessionId)) return rows;
  return rows.map((s) => (s.sessionId === sessionId ? patch(s) : s));
}

export function patchSessionRows(
  queryClient: QueryClient,
  trpc: Trpc,
  sessionId: string,
  patch: (row: SessionInfo) => SessionInfo,
): void {
  queryClient.setQueriesData<SessionWindowCache>(
    trpc.sessions.window.queryFilter(),
    (cache) => cache && patchWindowRow(cache, sessionId, patch),
  );
  for (const filter of [trpc.sessions.list.queryFilter(), trpc.sessions.search.queryFilter()]) {
    queryClient.setQueriesData<SessionInfo[]>(filter, (rows) => patchRows(rows, sessionId, patch));
  }
  queryClient.setQueriesData<SessionInfo | null>(
    trpc.sessions.get.queryFilter(),
    (row) => (row?.sessionId === sessionId ? patch(row) : row),
  );
}

export function removeSessionRows(queryClient: QueryClient, trpc: Trpc, sessionIds: ReadonlySet<string>): void {
  queryClient.setQueriesData<SessionWindowCache>(
    trpc.sessions.window.queryFilter(),
    (cache) => cache && removeFromWindow(cache, sessionIds),
  );
  for (const filter of [trpc.sessions.list.queryFilter(), trpc.sessions.search.queryFilter()]) {
    queryClient.setQueriesData<SessionInfo[]>(filter, (rows) => rows?.filter((s) => !sessionIds.has(s.sessionId)));
  }
}

export interface Throttled {
  (): void;
  cancel(): void;
}

/** Run `fn` at once, then at most once per `intervalMs`; calls in between collapse into one run at
 *  the end of the interval. */
export function throttle(fn: () => void, intervalMs: number): Throttled {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    timer = null;
    last = Date.now();
    fn();
  };
  const call = (() => {
    if (timer !== null) return;
    const wait = last + intervalMs - Date.now();
    if (wait <= 0) run();
    else timer = setTimeout(run, wait);
  }) as Throttled;
  call.cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return call;
}
