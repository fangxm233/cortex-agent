import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DecisionActionKind } from '@cortex-agent/ui-contract';
import { useToastOptional } from '@/design/Toast';
import { fmt, useVocab } from '@/i18n';
import { useTRPC } from '@/lib/trpc';
import { failureReason } from '@/lib/failure-reason';

// The decision rows' actions (mirror of useInteractionActions: no local row state, refetch settles).
// A failed request is reported (toast with the server's reason) and resolves false, so the row keeps
// the reply the reader typed for a retry.

export interface DecisionActions {
  /** Resolves true once the server took the response; false when it failed or one is in flight. */
  respond: (decisionId: string, action: DecisionActionKind, message?: string) => Promise<boolean> | void;
  /** Approve several in one go, one request after another, refetching once at the end. */
  approveAll?: (decisionIds: string[]) => void;
  busy: boolean;
}

export function useDecisionActions(sessionId: string): DecisionActions {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const L = useVocab();
  const toast = useToastOptional();
  const mut = useMutation(trpc.sessions.respondDecision.mutationOptions());

  const refresh = useCallback(() => {
    queryClient.invalidateQueries(trpc.sessions.transcript.queryFilter({ sessionId }));
  }, [queryClient, trpc, sessionId]);

  const respond = useCallback(async (decisionId: string, action: DecisionActionKind, message?: string) => {
    if (!sessionId || mut.isPending) return false;
    try {
      await mut.mutateAsync({ sessionId, decisionId, action, ...(message ? { message } : {}) });
      return true;
    } catch (error) {
      toast?.toast({ title: L.ixDecisionFailed, description: failureReason(error), tone: 'failed' });
      return false;
    } finally {
      refresh();
    }
  }, [sessionId, mut, refresh, toast, L]);

  const approveAll = useCallback((decisionIds: string[]) => {
    if (!sessionId || mut.isPending || decisionIds.length === 0) return;
    void (async () => {
      let done = 0;
      for (const decisionId of decisionIds) {
        try {
          await mut.mutateAsync({ sessionId, decisionId, action: 'approve' });
          done += 1;
        } catch (error) {
          // Stop at the first failure and say how far it got; the rest stay open for a retry.
          toast?.toast({
            title: fmt(L.ixApproveAllFailed, { done, total: decisionIds.length }),
            description: failureReason(error), tone: 'failed',
          });
          break;
        }
      }
      refresh();
    })();
  }, [sessionId, mut, refresh, toast, L]);

  return { respond, approveAll, busy: mut.isPending };
}
