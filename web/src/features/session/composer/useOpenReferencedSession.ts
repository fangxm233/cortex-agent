import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { sessionWindowKey, useSessionLoaders } from '@/features/projects/useProjectSessions';
import type { SessionWindowCache } from '@/features/projects/session-window-cache';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';

/** Desktop: open a referenced conversation in the workbench, the same writes the rail makes. One
 *  outside the loaded lists is fetched first; one that no longer exists opens nothing. */
export function useOpenReferencedSession(): (sessionId: string) => void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { setCurrentProject } = useCurrentProject();
  const { setSelectedSession } = useSelectedSession();
  const { ensureSession } = useSessionLoaders();
  return useCallback((sessionId: string) => {
    const go = (): void => {
      const cache = queryClient.getQueryData<SessionWindowCache>(sessionWindowKey(trpc));
      const row = [...(cache?.direct ?? []), ...(cache?.scheduled ?? [])].find((s) => s.sessionId === sessionId);
      if (!row) return;
      setCurrentProject(row.projectId);
      setSelectedSession(sessionId);
      navigate('/workbench');
    };
    const loading = ensureSession(sessionId);
    if (loading) void loading.then(go);
    else go();
  }, [trpc, queryClient, navigate, setCurrentProject, setSelectedSession, ensureSession]);
}
