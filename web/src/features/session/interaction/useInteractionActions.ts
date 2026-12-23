// Actions offered by transcript-inline cards (web-interactions-redesign). No local card
// state: the card IS a transcript row; answering/approving just fires the mutation and
// refetches the authoritative transcript. 'already-resolved' (another client / Slack / timeout
// won the race) and NOT_FOUND both settle the same way — refetch, which shows the final state.
//
// A request that fails says so: a toast carries the server's reason, and each action resolves
// false so the caller keeps what the user typed (and leaves the card actionable) for a retry.

import { useCallback, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useToastOptional } from '@/design/Toast';
import { useVocab } from '@/i18n';
import { failureReason } from '@/lib/failure-reason';
import { useTRPC } from '@/lib/trpc';

export interface InteractionActions {
  /** Submit the full per-question answer record (multi-select values pre-joined with ", ").
   *  Resolves true once the server took it; false when it failed (already reported) or a request
   *  is still in flight. */
  answerQuestion: (requestId: string, answers: Record<string, string>) => Promise<boolean>;
  approvePlan: (requestId: string) => Promise<boolean>;
  rejectPlan: (requestId: string, feedback: string) => Promise<boolean>;
  /** Decline the auto-resume promised after a rate limit interrupted this session. */
  cancelResume: () => void;
  /** True once this session's resume has been declined — the control stays visible but inert. */
  resumeCancelled: boolean;
  busy: boolean;
}

export function useInteractionActions(sessionId: string): InteractionActions {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const L = useVocab();
  const toast = useToastOptional();

  const answerMut = useMutation(trpc.sessions.answerQuestion.mutationOptions());
  const respondMut = useMutation(trpc.sessions.respondPlan.mutationOptions());
  const cancelResumeMut = useMutation(trpc.sessions.cancelResume.mutationOptions());
  // Keyed by session so switching conversations cannot inherit another one's cancelled state.
  const [cancelledFor, setCancelledFor] = useState<string | null>(null);

  const refresh = useCallback(() => {
    queryClient.invalidateQueries(trpc.sessions.transcript.queryFilter({ sessionId }));
    queryClient.invalidateQueries(trpc.sessions.pendingInteraction.queryFilter());
  }, [queryClient, trpc, sessionId]);

  const settle = useCallback(async (request: Promise<unknown>, failedTitle: string): Promise<boolean> => {
    try {
      await request;
      return true;
    } catch (error) {
      toast?.toast({ title: failedTitle, description: failureReason(error), tone: 'failed' });
      return false;
    } finally {
      refresh();
    }
  }, [refresh, toast]);

  // The mutation results are new objects on every render; the actions read them through refs so
  // they — and the actions object — stay the same between renders, and memoized transcript rows
  // that receive them are not re-rendered by every streamed delta.
  const mutations = useRef({ answerMut, respondMut, cancelResumeMut });
  mutations.current = { answerMut, respondMut, cancelResumeMut };

  const answerQuestion = useCallback((requestId: string, answers: Record<string, string>) => {
    const { answerMut: m } = mutations.current;
    if (m.isPending) return Promise.resolve(false);
    return settle(m.mutateAsync({ requestId, answers, sessionId }), L.ixAnswerFailed);
  }, [settle, sessionId, L]);

  const approvePlan = useCallback((requestId: string) => {
    const { respondMut: m } = mutations.current;
    if (m.isPending) return Promise.resolve(false);
    return settle(m.mutateAsync({ requestId, approved: true }), L.ixApproveFailed);
  }, [settle, L]);

  const rejectPlan = useCallback((requestId: string, feedback: string) => {
    const { respondMut: m } = mutations.current;
    if (m.isPending) return Promise.resolve(false);
    return settle(m.mutateAsync({ requestId, approved: false, feedback }), L.ixRejectFailed);
  }, [settle, L]);

  const cancelResume = useCallback(() => {
    const { cancelResumeMut: m } = mutations.current;
    if (m.isPending) return;
    m.mutate({ sessionId }, {
      // Settled either way: a resume that already fired reports cancelled:false, and the control
      // is spent regardless.
      onSettled: () => { setCancelledFor(sessionId); refresh(); },
    });
  }, [refresh, sessionId]);

  const resumeCancelled = cancelledFor === sessionId;
  const busy = answerMut.isPending || respondMut.isPending;
  return useMemo(() => ({
    answerQuestion, approvePlan, rejectPlan, cancelResume, resumeCancelled, busy,
  }), [answerQuestion, approvePlan, rejectPlan, cancelResume, resumeCancelled, busy]);
}
