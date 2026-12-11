import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import type {
  AgendaItemInfo, AgendaItemInput, AgendaListResult, AgendaMemosQuery, AgendaScope, AgendaSettings, AgendaSettingsPatch, AgendaUpdateInput,
} from './agenda-types';

// Every agenda read and write goes through here, so the query keys live in one place. A write
// refetches every agenda query: one change can move occurrences across months, the badge and the
// mobile card at once.

export interface AgendaRange {
  from: number;
  to: number;
  projectId?: string;
  includeDone?: boolean;
}

export interface AgendaRemoveInput {
  id: string;
  occurrence?: string;
  scope?: AgendaScope;
}

export function useInvalidateAgenda(): () => Promise<void> {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return async () => {
    await Promise.all([
      queryClient.invalidateQueries(trpc.agenda.list.queryFilter()),
      queryClient.invalidateQueries(trpc.agenda.memos.queryFilter()),
      queryClient.invalidateQueries(trpc.agenda.get.queryFilter()),
      queryClient.invalidateQueries(trpc.agenda.settings.queryFilter()),
    ]);
  };
}

export function useAgendaList(range: AgendaRange | null): {
  data: AgendaListResult | undefined; isLoading: boolean; isError: boolean;
} {
  const trpc = useTRPC();
  const query = useQuery({
    ...trpc.agenda.list.queryOptions(range ?? { from: 0, to: 0 }),
    enabled: !!range, placeholderData: keepPreviousData,
  });
  return { data: query.data, isLoading: query.isLoading, isError: query.isError };
}

/** The memos, open ones then done ones, as the server orders them; null disables the query. */
export function useAgendaMemoList(query: AgendaMemosQuery | null): { data: AgendaItemInfo[] | undefined; isError: boolean } {
  const trpc = useTRPC();
  const result = useQuery({ ...trpc.agenda.memos.queryOptions(query ?? {}), enabled: !!query, placeholderData: keepPreviousData });
  return { data: result.data, isError: result.isError };
}

export function useAgendaItem(id: string | null): AgendaItemInfo | undefined {
  const trpc = useTRPC();
  return useQuery({ ...trpc.agenda.get.queryOptions({ id: id ?? '' }), enabled: !!id, retry: false }).data;
}

export function useAgendaSettings(): AgendaSettings | undefined {
  const trpc = useTRPC();
  return useQuery(trpc.agenda.settings.queryOptions({})).data;
}

export interface AgendaMutations {
  add: (input: AgendaItemInput) => Promise<AgendaItemInfo>;
  update: (input: AgendaUpdateInput) => Promise<AgendaItemInfo>;
  remove: (input: AgendaRemoveInput) => Promise<void>;
  updateSettings: (patch: AgendaSettingsPatch) => Promise<AgendaSettings>;
  pending: boolean;
}

export function useAgendaMutations(): AgendaMutations {
  const trpc = useTRPC();
  const invalidate = useInvalidateAgenda();
  const settled = () => { void invalidate(); };
  const add = useMutation(trpc.agenda.add.mutationOptions({ onSettled: settled }));
  const update = useMutation(trpc.agenda.update.mutationOptions({ onSettled: settled }));
  const remove = useMutation(trpc.agenda.remove.mutationOptions({ onSettled: settled }));
  const settings = useMutation(trpc.agenda.updateSettings.mutationOptions({ onSettled: settled }));
  return {
    add: (input) => add.mutateAsync(input),
    update: (input) => update.mutateAsync(input),
    remove: async (input) => { await remove.mutateAsync(input); },
    updateSettings: (patch) => settings.mutateAsync(patch),
    pending: add.isPending || update.isPending || remove.isPending,
  };
}
