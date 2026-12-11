import { useEffect, useRef } from 'react';
import { useTRPCClient } from '@/lib/trpc';
import { useLiveConnection, useLiveEvents } from '@/features/live/LiveEventsProvider';
import type { AgendaReminderFired } from './agenda-types';
import { catchUpReminders, createReminderLedger, parseReminder } from './agenda-reminder-vm';

const AGENDA_REMINDER = ['agenda.reminder'] as const;

// One ledger per page: a chrome swap remounts the feed but must not replay what was shown.
const ledger = createReminderLedger();

/**
 * Hands each fired reminder to `onReminder` once: live off the shared stream, and after the stream
 * reconnects, the recent ones it missed meanwhile (`agenda.recentReminders`).
 */
export function useAgendaReminders(onReminder: (fired: AgendaReminderFired) => void): void {
  const client = useTRPCClient();
  const handler = useRef(onReminder);
  handler.current = onReminder;
  const lastSeen = useRef(Date.now());
  const offer = (fired: AgendaReminderFired) => {
    lastSeen.current = Math.max(lastSeen.current, fired.firedAt ?? 0);
    if (ledger.admit(fired.id)) handler.current(fired);
  };
  useLiveEvents(AGENDA_REMINDER, (ev) => {
    const fired = parseReminder(ev.payload);
    if (fired) offer(fired);
  });
  const { reconnectEpoch } = useLiveConnection();
  useEffect(() => {
    if (reconnectEpoch === 0) return;
    const since = lastSeen.current;
    void client.agenda.recentReminders.query({ since }).then((list) => {
      catchUpReminders(list, since, Date.now()).forEach(offer);
    }).catch(() => undefined);
    // `offer` reads refs only; the fetch is keyed on the reconnect alone.
  }, [reconnectEpoch, client]); // eslint-disable-line react-hooks/exhaustive-deps
}
