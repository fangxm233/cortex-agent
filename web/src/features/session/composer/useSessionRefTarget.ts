import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useAllSessions } from '@/features/projects/useProjectSessions';

const LOOKUP_STALE_MS = 60_000;

/** Whether a referenced conversation is gone. One the loaded lists hold exists; any other is asked
 *  for once, and a null answer means it was deleted. */
export function useSessionRefTarget(sessionId: string): { deleted: boolean } {
  const trpc = useTRPC();
  const direct = useAllSessions('direct').data;
  const scheduled = useAllSessions('scheduled').data;
  const known = !!direct?.some((s) => s.sessionId === sessionId) || !!scheduled?.some((s) => s.sessionId === sessionId);
  const lookup = useQuery({
    ...trpc.sessions.get.queryOptions({ sessionId }),
    enabled: !!direct && !known, staleTime: LOOKUP_STALE_MS, retry: false,
  });
  return { deleted: !known && lookup.data === null };
}
