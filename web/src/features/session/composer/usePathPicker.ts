import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FsListing } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import {
  buildPathSuggestions, listTarget, type PathQuery, type PathSuggestion, type PickedPath,
} from './path-picker';

export const PATH_LIST_DEBOUNCE_MS = 150;
const LIST_STALE_MS = 30_000;

export interface PathPicker {
  suggestions: PathSuggestion[];
  /** The listed folder, once loaded; null for a query that lists nothing. */
  listing: FsListing | null;
  loading: boolean;
  /** Why the folder could not be listed (offline device, missing folder…). */
  error: string | null;
  /** Online connected devices, by name. */
  devices: string[];
  /** Record a pick at the top of the shared recent list. */
  touch: (picked: PickedPath) => void;
}

function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function useRecentTouch() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const touch = useMutation(trpc.fs.touchRecent.mutationOptions({
    onSuccess: (recent) => queryClient.setQueryData(trpc.fs.recent.queryKey({}), recent),
  }));
  return (picked: PickedPath): void => {
    touch.mutate({ ...(picked.device ? { device: picked.device } : {}), path: picked.path, kind: picked.kind });
  };
}

/**
 * Directory data behind a path query (null = the picker is closed): the listing of the queried
 * folder, the recent picks and the online devices. A folder is fetched once typing has rested for
 * PATH_LIST_DEBOUNCE_MS; one already fetched shows straight from the query cache.
 */
export function usePathPicker(query: PathQuery | null): PathPicker {
  const trpc = useTRPC();
  const open = query !== null;
  const target = query ? listTarget(query) : null;
  const key = target ? JSON.stringify(target) : null;
  const settled = useSettled(key, PATH_LIST_DEBOUNCE_MS);
  const list = useQuery({
    ...trpc.fs.list.queryOptions(target ?? { path: '~' }),
    enabled: open && key !== null && settled === key,
    staleTime: LIST_STALE_MS,
    retry: false,
  });
  const recent = useQuery({ ...trpc.fs.recent.queryOptions({}), enabled: open, staleTime: 10_000 });
  const machines = useQuery({ ...trpc.machines.list.queryOptions({}), enabled: open, staleTime: 15_000 });
  const touch = useRecentTouch();
  const devices = (machines.data ?? []).filter((machine) => machine.online).map((machine) => machine.name);
  const listing = target ? list.data ?? null : null;
  const error = target && list.error ? list.error.message : null;
  const suggestions = query
    ? buildPathSuggestions(query, { recent: recent.data ?? [], devices, listing })
    : [];
  return { suggestions, listing, loading: !!target && !listing && !error, error, devices, touch };
}
