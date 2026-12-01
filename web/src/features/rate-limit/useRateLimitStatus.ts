import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useLang } from '@/i18n';
import { useLiveConnection, useLiveEvents } from '@/features/live/LiveEventsProvider';
import { RATE_LIMIT_LIVE_EVENTS } from '@/features/live/live-events';
import { buildRateLimitView, type RateLimitView } from './rate-limit-vm';

function currentEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** The quota gate, refetched on every rate-limit change and reconnect; the clock ticks while shown. */
export function useRateLimitStatus(): RateLimitView | null {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const lang = useLang();
  const query = useQuery(trpc.system.quotaGate.queryOptions({}));
  const { reconnectEpoch } = useLiveConnection();
  const [nowSec, setNowSec] = useState(currentEpochSeconds);

  const invalidate = () => {
    void queryClient.invalidateQueries(trpc.system.quotaGate.queryFilter());
  };
  useLiveEvents(RATE_LIMIT_LIVE_EVENTS, invalidate);

  useEffect(() => {
    if (reconnectEpoch > 0) invalidate();
  }, [reconnectEpoch]);

  const active = (query.data?.accounts.length ?? 0) > 0 || (query.data?.held.length ?? 0) > 0;
  useEffect(() => {
    if (!active) return;
    setNowSec(currentEpochSeconds());
    const timer = window.setInterval(() => setNowSec(currentEpochSeconds()), 30_000);
    return () => window.clearInterval(timer);
  }, [active]);

  return buildRateLimitView(query.data, nowSec, lang);
}

/** Release / restore an account and send on / discard a session's held work; each refreshes the gate. */
export function useQuotaActions() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const onSuccess = () => void queryClient.invalidateQueries(trpc.system.quotaGate.queryFilter());
  return {
    release: useMutation(trpc.system.quotaRelease.mutationOptions({ onSuccess })),
    restore: useMutation(trpc.system.quotaRestore.mutationOptions({ onSuccess })),
    send: useMutation(trpc.system.quotaHeldSend.mutationOptions({ onSuccess })),
    discard: useMutation(trpc.system.quotaHeldDiscard.mutationOptions({ onSuccess })),
    clearOutage: useMutation(trpc.system.clearRateLimit.mutationOptions({ onSuccess })),
  };
}
