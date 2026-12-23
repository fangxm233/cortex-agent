import { useEffect, useRef } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { patchSessionRows } from '@/features/projects/session-list-refresh';
import { useScreenActive } from '@/design/screen-active';

const MARK_READ_DEBOUNCE_MS = 800;

/** The server stamped these read: say so in the cached rows rather than refetching every list. */
function markRowsRead(queryClient: QueryClient, trpc: ReturnType<typeof useTRPC>, sessionIds: string[]): void {
  const lastReadAt = new Date().toISOString();
  for (const id of sessionIds) patchSessionRows(queryClient, trpc, id, (row) => ({ ...row, unread: false, lastReadAt }));
}

/**
 * Unread tracking write side: stamp the OPEN session read (`sessions.markRead` → registry
 * lastReadAt) whenever the user is actually looking at it, so `SessionInfo.unread`
 * (= lastUsedAt > lastReadAt) only flags activity that landed while they were away.
 *
 * Fires (debounced, only while `document.visibilityState === 'visible'`):
 *  • on session select / mount;
 *  • on a change of `activitySignal` while viewing (the chat passes its running state), so the
 *    turn-end lastUsedAt bump never leaves the currently-open session marked unread;
 *  • on the tab becoming visible again (returning to a backgrounded tab = reading it now).
 * On success, marks the cached rows read so the unread highlight clears everywhere.
 */
export function useMarkSessionRead(sessionId: string, activitySignal: unknown): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const markRead = useMutation(
    trpc.sessions.markRead.mutationOptions({
      onSuccess: (_data, { sessionId }) => markRowsRead(queryClient, trpc, [sessionId]),
    }),
  );
  // Keep the latest mutate in a ref so effects don't re-run on mutation identity changes.
  const mutateRef = useRef(markRead.mutate);
  mutateRef.current = markRead.mutate;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A chat kept mounted behind another phone screen is not being read; coming back to it is.
  const onScreen = useScreenActive();

  useEffect(() => {
    if (!sessionId || !onScreen) return;

    const fire = () => {
      if (document.visibilityState !== 'visible') return;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        mutateRef.current({ sessionId });
      }, MARK_READ_DEBOUNCE_MS);
    };

    fire();
    const onVisible = () => {
      if (document.visibilityState === 'visible') fire();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (timer.current) clearTimeout(timer.current);
    };
    // activitySignal re-arms the debounce on live events while viewing.
  }, [sessionId, activitySignal, onScreen]);
}

/**
 * Unread tracking, explicit form: stamp a whole set of sessions read in one round trip
 * (`sessions.markManyRead`) without opening any of them. Backs the run list's「mark all read」,
 * where a repeating schedule has piled up runs the user does not intend to read one by one.
 * Marks the cached rows read on success so the dots clear in the rail and the run list at once.
 */
export function useMarkManyRead(): {
  markManyRead: (sessionIds: string[]) => void;
  pending: boolean;
} {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const markMany = useMutation(
    trpc.sessions.markManyRead.mutationOptions({
      onSuccess: (_data, { sessionIds }) => markRowsRead(queryClient, trpc, sessionIds),
    }),
  );
  return {
    markManyRead: (sessionIds: string[]) => {
      if (sessionIds.length === 0) return;
      markMany.mutate({ sessionIds });
    },
    pending: markMany.isPending,
  };
}
