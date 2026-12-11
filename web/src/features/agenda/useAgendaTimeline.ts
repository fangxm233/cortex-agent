import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import type { AgendaListResult } from './agenda-types';
import {
  growSpan, initialSpan, jumpMonth, mergeChunks, monthKey, monthOf, monthRange, overdueBar, spanMonths, spanWith, timelineMonths,
  type ListJump, type MonthCursor, type MonthSpan, type OverdueBar, type TimelineMonth,
} from './agenda-vm';

// The continuous list's data: one agenda query per month it holds (the server caps what a single
// query returns), merged into months of days. The span starts two months back and three ahead,
// grows at an edge on request, and stretches to reach any month a jump names.

/** A scroll the list owes: `seq` tells a repeated jump (Today twice) from the one already made. */
export interface ListRequest {
  jump: ListJump;
  seq: number;
}

export interface AgendaTimeline {
  months: TimelineMonth[];
  /** Every loaded month as one result (items for the editor, occurrences for a focus). */
  merged: AgendaListResult | undefined;
  overdue: OverdueBar | null;
  loadFailed: boolean;
  grow: (edge: 'before' | 'after') => void;
}

export interface AgendaTimelineOptions {
  enabled: boolean;
  zone: string;
  now: number;
  projectId?: string;
  includeDone: boolean;
  request: ListRequest;
}

interface Chunks {
  data: (AgendaListResult | undefined)[];
  failed: boolean;
}

// Module level, so the combined value stays the same object until a query changes.
function combineChunks(results: { data?: AgendaListResult; isError: boolean }[]): Chunks {
  return { data: results.map((result) => result.data), failed: results.some((result) => result.isError) };
}

/** Each month's latest answer, kept while a changed filter refetches, so the list keeps its shape
 *  (and its scroll position) instead of collapsing to empty months for a moment. */
function useRemembered(months: MonthCursor[], data: (AgendaListResult | undefined)[]): (AgendaListResult | undefined)[] {
  const memory = useRef(new Map<string, AgendaListResult>());
  return useMemo(() => months.map((month, i) => {
    const key = monthKey(month);
    const fresh = data[i];
    if (fresh) memory.current.set(key, fresh);
    return fresh ?? memory.current.get(key);
  }), [months, data]);
}

function useMonthChunks(months: MonthCursor[], options: AgendaTimelineOptions): Chunks {
  const trpc = useTRPC();
  const { enabled, zone, projectId, includeDone } = options;
  const chunks = useQueries({
    queries: months.map((month) => ({
      ...trpc.agenda.list.queryOptions({ ...monthRange(month, zone), projectId, includeDone }), enabled,
    })),
    combine: combineChunks,
  });
  return { data: useRemembered(months, chunks.data), failed: chunks.failed };
}

export function useAgendaTimeline(options: AgendaTimelineOptions): AgendaTimeline {
  const { zone, now, request } = options;
  const [span, setSpan] = useState<MonthSpan>(() => initialSpan(monthOf(Date.now(), zone)));
  useEffect(() => {
    setSpan((current) => spanWith(current, jumpMonth(request.jump, monthOf(Date.now(), zone))));
  }, [request, zone]);
  const months = useMemo(() => spanMonths(span), [span]);
  const chunks = useMonthChunks(months, options);
  const merged = useMemo(() => (chunks.data.some(Boolean) ? mergeChunks(chunks.data) : undefined), [chunks.data]);
  return {
    months: useMemo(() => timelineMonths(span, chunks.data, zone, now), [span, chunks.data, zone, now]),
    merged,
    overdue: useMemo(() => overdueBar(merged, zone), [merged, zone]),
    loadFailed: chunks.failed && !merged,
    grow: useCallback((edge: 'before' | 'after') => setSpan((current) => growSpan(current, edge)), []),
  };
}
