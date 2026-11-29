import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useNowTick } from '@/lib/useNowTick';
import { cacheHeatState, type CacheHeatState } from './cache-heat';

/** The server clock moves on a keep-warm refresh between turns; a minute is close enough there. */
const REFRESH_MS = 60_000;
const TICK_MS = 30_000;

/** The open session's prompt cache heat, refetched as each turn ends; null when it has none. */
export function useCacheHeat(sessionId: string | null, running: boolean): CacheHeatState | null {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.sessions.cacheHeat.queryOptions({ sessionId: sessionId ?? '' }),
    enabled: !!sessionId,
    refetchInterval: REFRESH_MS,
  });
  const { refetch } = query;
  useEffect(() => {
    if (sessionId && !running) void refetch();
  }, [sessionId, running, refetch]);
  const now = useNowTick(!!query.data && !running, TICK_MS);
  return cacheHeatState(query.data ?? null, now, running);
}
