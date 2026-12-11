import { useEffect, useRef } from 'react';
import { useLiveConnection, useLiveEvents } from '@/features/live/LiveEventsProvider';
import { useInvalidateAgenda } from './useAgendaResource';

const AGENDA_CHANGED = ['agenda.changed'] as const;

/** Refetches the agenda queries on `agenda.changed` and after the live stream reconnects (changes
 *  made while it was down never arrived). Mounted once per chrome. */
export function useAgendaLiveSync(): void {
  const invalidate = useInvalidateAgenda();
  useLiveEvents(AGENDA_CHANGED, () => { void invalidate(); });
  const { reconnectEpoch } = useLiveConnection();
  const seen = useRef(reconnectEpoch);
  useEffect(() => {
    if (seen.current === reconnectEpoch) return;
    seen.current = reconnectEpoch;
    void invalidate();
  }, [reconnectEpoch, invalidate]);
}

/** Renders nothing; keeps every agenda surface of the chrome it is mounted in current. */
export function AgendaLiveSync(): null {
  useAgendaLiveSync();
  return null;
}
