import { useMemo } from 'react';
import { addDays, deviceTimeZone, zonedDateKey } from '@/lib/zoned-time';
import { useNowTick } from '@/lib/useNowTick';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { dateRange, upcoming } from './agenda-vm';
import { useAgendaList } from './useAgendaResource';

// The next few open items across every project, for the phone's project-panel card: overdue
// deadlines first, then what is still ahead in the coming two weeks.

const HORIZON_DAYS = 14;

export interface AgendaUpcoming {
  rows: AgendaOccurrenceInfo[];
  zone: string;
  now: number;
  loaded: boolean;
}

export function useAgendaUpcoming(limit: number): AgendaUpcoming {
  const zone = useMemo(deviceTimeZone, []);
  const now = useNowTick(true, 60_000);
  const today = zonedDateKey(now, zone);
  const range = useMemo(() => dateRange(today, addDays(today, HORIZON_DAYS), zone), [today, zone]);
  const { data } = useAgendaList(range);
  return { rows: upcoming(data, now, limit), zone, now, loaded: !!data };
}
