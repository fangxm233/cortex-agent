import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AllowedPath } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import { addAllowedPath, removeAllowedPath, setAllowedPathWrite } from './allowed-paths';
import { invalidateSessionLists } from '@/features/projects/session-list-refresh';

/** A clean conversation's authorized paths, as the composer edits them. */
export interface AllowedPathsControl {
  paths: AllowedPath[];
  add: (target: { device?: string; path: string }) => void;
  remove: (key: string) => void;
  setWrite: (key: string, write: boolean) => void;
  /** Why the last change was refused; the list is back to what the session holds. */
  error: string | null;
}

export interface AllowedPathsScope {
  /** Null while the conversation is not clean: there is no list to edit. */
  mode: 'draft' | 'session' | null;
  sessionId: string;
  /** A draft's list and how to change it. */
  draftPaths?: AllowedPath[];
  setDraftPaths: (paths: AllowedPath[]) => void;
  /** A running session's list, from its row. */
  sessionPaths?: AllowedPath[];
}

function useSessionPathsWriter(sessionId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [local, setLocal] = useState<{ sessionId: string; paths: AllowedPath[] } | null>(null);
  const seq = useRef(0);
  const mutation = useMutation(trpc.sessions.setAllowedPaths.mutationOptions());
  const write = (paths: AllowedPath[]): void => {
    const mine = ++seq.current;
    setLocal({ sessionId, paths });
    mutation.mutate({ sessionId, allowedPaths: paths }, {
      // The row brings the stored list back; until then the edit shows as made.
      onSuccess: async () => {
        await invalidateSessionLists(queryClient, trpc);
        if (seq.current === mine) setLocal(null);
      },
      onError: () => { if (seq.current === mine) setLocal(null); },
    });
  };
  const localPaths = local?.sessionId === sessionId ? local.paths : null;
  return { write, localPaths, error: mutation.error?.message ?? null };
}

/**
 * The authorized-path list of a clean draft (kept with the draft, sent when it is created) or of a
 * running clean session (saved right away; the agent sees it on its next turn). Null otherwise.
 */
export function useAllowedPaths(scope: AllowedPathsScope): AllowedPathsControl | null {
  const session = useSessionPathsWriter(scope.sessionId);
  if (!scope.mode) return null;
  const draft = scope.mode === 'draft';
  const paths = draft ? scope.draftPaths ?? [] : session.localPaths ?? scope.sessionPaths ?? [];
  const write = draft ? scope.setDraftPaths : session.write;
  return {
    paths,
    add: (target) => {
      const next = addAllowedPath(paths, target);
      if (next !== paths) write(next);
    },
    remove: (key) => write(removeAllowedPath(paths, key)),
    setWrite: (key, value) => write(setAllowedPathWrite(paths, key, value)),
    error: draft ? null : session.error,
  };
}
