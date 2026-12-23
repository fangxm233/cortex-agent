import { useCallback, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SessionTranscript } from '@cortex-agent/ui-contract';
import { useTRPC, useTRPCClient } from '@/lib/trpc';
import { deltaBase, mergeTranscriptDelta, prependTranscriptPage } from './transcript-delta';
import { recordTranscriptFetch } from './transcript-fetch-log';

// Every surface that shows a transcript goes through here, so the cursor is kept in exactly one
// place: the cached response itself. Live events keep invalidating the query as before — the
// difference is what the refetch costs. The query KEY is the plain
// `{ sessionId, compactSubagents: true }` one, so every existing
// `invalidateQueries(trpc.sessions.transcript.queryFilter({ sessionId }))` still matches.
//
// A long session opens on its last turns only (`tailRows`); older turns are put in front of the
// cache a page at a time as the reader scrolls up (`useOlderTranscript`). A server that does not
// page answers with the whole transcript and no `page`, which reads as everything loaded.

/** Rows the first read asks for. */
export const TRANSCRIPT_TAIL_ROWS = 200;
/** Rows each older page asks for. */
export const TRANSCRIPT_PAGE_ROWS = 400;

export function useTranscriptQuery(sessionId: string) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const options = trpc.sessions.transcript.queryOptions({ sessionId, compactSubagents: true });

  return useQuery({
    ...options,
    enabled: !!sessionId,
    queryFn: async (): Promise<SessionTranscript> => {
      const start = performance.now();
      try {
        return await readTranscript();
      } finally {
        recordTranscriptFetch(sessionId, start, performance.now());
      }
    },
  });

  async function readTranscript(): Promise<SessionTranscript> {
    const input = { sessionId, compactSubagents: true, tailRows: TRANSCRIPT_TAIL_ROWS } as const;
    // Read the cached value ONCE and merge against that same object: a concurrent write cannot
    // then leave us folding a delta onto a transcript it was not computed from. The one write
    // allowed meanwhile is an older page put in front of it, which keeps the cursor.
    const previous = queryClient.getQueryData<SessionTranscript>(options.queryKey);
    if (previous?.cursor) {
      const response = await client.sessions.transcript.query({ ...input, since: previous.cursor });
      const latest = queryClient.getQueryData<SessionTranscript>(options.queryKey);
      const merged = mergeTranscriptDelta(deltaBase(previous, latest), response);
      if (merged) return merged;
    }
    return await client.sessions.transcript.query(input);
  }
}

export interface OlderTranscript {
  /** Turns before the loaded ones exist. */
  hasMore: boolean;
  /** Put the previous page in front of the cached transcript. One load at a time; after a failure
   *  it waits for `retryOlder` instead of asking again on every scroll. */
  loadOlder: () => void;
  /** An older page is on its way, or the last one failed; null otherwise. */
  olderState: 'loading' | 'error' | null;
  /** Ask for the page that failed again. */
  retryOlder: () => void;
}

/** The older history of the transcript `useTranscriptQuery` holds for `sessionId`. */
export function useOlderTranscript(sessionId: string, transcript: SessionTranscript | undefined): OlderTranscript {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  /** The session a page is being read for. */
  const loading = useRef<string | null>(null);
  /** The session whose last page failed; loads wait for a retry. */
  const failed = useRef<string | null>(null);
  // Mirrors of the refs above for the render: which session is loading / failed.
  const [state, setState] = useState<{ sessionId: string; kind: 'loading' | 'error' } | null>(null);
  const read = useCallback((): void => {
    const queryKey = trpc.sessions.transcript.queryKey({ sessionId, compactSubagents: true });
    const current = queryClient.getQueryData<SessionTranscript>(queryKey);
    if (loading.current === sessionId || !current?.page?.hasMore) return;
    const asked = { beforeRow: current.page.startRow, cursor: current.cursor };
    loading.current = sessionId;
    failed.current = null;
    setState({ sessionId, kind: 'loading' });
    void client.sessions.transcript.query({
      sessionId, compactSubagents: true, beforeRow: asked.beforeRow, pageRows: TRANSCRIPT_PAGE_ROWS,
    }).then((older) => {
      const next = prependTranscriptPage(queryClient.getQueryData<SessionTranscript>(queryKey), older, asked);
      if (next) queryClient.setQueryData(queryKey, next);
      else void queryClient.invalidateQueries(trpc.sessions.transcript.queryFilter({ sessionId }));
      setState((prev) => (prev?.sessionId === sessionId ? null : prev));
    }, () => {
      failed.current = sessionId;
      setState((prev) => (prev?.sessionId === sessionId ? { sessionId, kind: 'error' } : prev));
    }).finally(() => {
      if (loading.current === sessionId) loading.current = null;
    });
  }, [trpc, client, queryClient, sessionId]);
  const loadOlder = useCallback((): void => {
    if (failed.current === sessionId) return;
    read();
  }, [read, sessionId]);
  return {
    hasMore: !!transcript?.page?.hasMore,
    loadOlder,
    olderState: state?.sessionId === sessionId ? state.kind : null,
    retryOlder: read,
  };
}
