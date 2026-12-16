import { useMemo } from 'react';
import { deviceTimeZone, zonedDateKey } from '@/lib/zoned-time';
import { useNowTick } from '@/lib/useNowTick';
import { badgeCount, dateRange } from './agenda-vm';
import { useAgendaList } from './useAgendaResource';

// Today's open items still ahead plus overdue deadlines, for the agenda key's badge. The window follows the
// device's day; live `agenda.changed` events refetch it like every other agenda query.

export function useAgendaBadge(): number {
  const zone = useMemo(deviceTimeZone, []);
  const now = useNowTick(true, 60_000);
  const today = zonedDateKey(now, zone);
  const range = useMemo(() => dateRange(today, today, zone), [today, zone]);
  const { data } = useAgendaList(range);
  return badgeCount(data, zone, now);
}
