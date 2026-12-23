import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApprovalInfo } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';

export interface ApprovalQueue {
  entries: ApprovalInfo[];
  approve: (id: string) => Promise<void>;
  reject: (id: string, feedback?: string) => Promise<void>;
  isPending: boolean;
  /** The first load is still running — no answer yet, so "nothing pending" would be a guess. */
  loading: boolean;
  /** The list could not be loaded (and there is no earlier copy to show). */
  error: unknown;
  /** Load the list again after an error. */
  retry: () => void;
}

export interface ApprovalQueueOptions {
  /** Lets a conditionally visible surface retain hook order without loading while hidden. */
  enabled?: boolean;
}

/** Owns only the server-backed pending queue and its decision/cache protocol. */
export function useApprovalQueue({ enabled = true }: ApprovalQueueOptions = {}): ApprovalQueue {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const list = useQuery({
    ...trpc.approvals.list.queryOptions({ status: 'pending' }),
    enabled,
  });
  const invalidate = () => queryClient.invalidateQueries(trpc.approvals.list.queryFilter());
  const approveMutation = useMutation(
    trpc.approvals.approve.mutationOptions({ onSettled: invalidate }),
  );
  const rejectMutation = useMutation(
    trpc.approvals.reject.mutationOptions({ onSettled: invalidate }),
  );

  const approve = async (id: string): Promise<void> => {
    await approveMutation.mutateAsync({ id });
  };
  const reject = async (id: string, feedback = ''): Promise<void> => {
    await rejectMutation.mutateAsync({ id, feedback: feedback.trim() || undefined });
  };

  return {
    entries: list.data ?? [],
    approve,
    reject,
    isPending: approveMutation.isPending || rejectMutation.isPending,
    loading: enabled && list.isLoading,
    error: list.data === undefined ? list.error : null,
    retry: () => { void list.refetch(); },
  };
}
