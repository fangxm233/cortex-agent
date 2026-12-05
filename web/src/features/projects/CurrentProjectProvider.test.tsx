import { act, create } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { CurrentProjectProvider, useCurrentProject } from '@/features/projects/CurrentProjectProvider';

function staticQuery(key: string, value: unknown) {
  return {
    queryOptions: () => ({
      queryKey: [key],
      queryFn: async () => value,
      initialData: value,
    }),
  };
}

const SESSION_ROWS = vi.hoisted(() => [
        {
          sessionId: 'old', backendSessionId: null, projectId: 'alpha', backend: 'claude',
          kind: 'local', origin: 'direct', createdAt: '2026-07-01T00:00:00Z',
          lastUsedAt: '2026-07-01T00:00:00Z', resumable: true, label: null, selection: null,
          running: false, backgroundRunning: false, awaitingInput: false, numTurns: null,
          costUsd: null, unread: false, scheduleId: null,
        },
        {
          sessionId: 'new', backendSessionId: null, projectId: 'beta', backend: 'claude',
          kind: 'local', origin: 'direct', createdAt: '2026-07-02T00:00:00Z',
          lastUsedAt: '2026-07-02T00:00:00Z', resumable: true, label: null, selection: null,
          running: false, backgroundRunning: false, awaitingInput: false, numTurns: null,
          costUsd: null, unread: false, scheduleId: null,
        },
]);

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    projects: {
      list: staticQuery('projects.list', [
        { id: 'alpha', kind: 'research', contextDir: '/alpha', hasMission: true, conduits: {} },
        { id: 'beta', kind: 'research', contextDir: '/beta', hasMission: true, conduits: {} },
      ]),
    },
    sessions: { window: { queryKey: () => ['sessions.window'] } },
  }),
  useTRPCClient: () => ({
    sessions: { window: { query: async () => ({ direct: SESSION_ROWS, scheduled: [], counts: {} }) } },
  }),
  trpcErrorCode: () => null,
}));

let observed: ReturnType<typeof useCurrentProject> | null = null;

function Probe() {
  observed = useCurrentProject();
  return null;
}

/** Let async query results land, one act-wrapped tick at a time, until `check` passes. */
async function settle(check: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    check();
  });
}

function Wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('CurrentProjectProvider', () => {
  it('derives the latest session project and then preserves an explicit selection', async () => {
    await act(async () => {
      create(
        <Wrapper>
          <CurrentProjectProvider><Probe /></CurrentProjectProvider>
        </Wrapper>,
      );
    });
    // The session window arrives from an async request; react-query notifies on a later tick.
    await settle(() => expect(observed?.currentProjectId).toBe('beta'));
    expect(observed?.projects.map((project) => project.id)).toEqual(['alpha', 'beta']);

    act(() => observed?.setCurrentProject('alpha'));
    act(() => observed?.setProjectOrder(['beta', 'alpha']));

    expect(observed?.currentProjectId).toBe('alpha');
    expect(observed?.projectOrder).toEqual(['beta', 'alpha']);
  });

  it('keeps the derived project when another project becomes most recent', async () => {
    // Own probe: the first case's tree stays mounted and keeps writing the shared `observed`.
    let current: string | null | undefined;
    function LocalProbe() {
      current = useCurrentProject().currentProjectId;
      return null;
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      create(
        <QueryClientProvider client={queryClient}>
          <CurrentProjectProvider><LocalProbe /></CurrentProjectProvider>
        </QueryClientProvider>,
      );
    });
    await settle(() => expect(current).toBe('beta'));

    const window = queryClient.getQueryData<{ direct: Array<Record<string, unknown>> }>(['sessions.window']);
    await act(async () => {
      queryClient.setQueryData(['sessions.window'], {
        ...window,
        direct: (window?.direct ?? []).map((session) => (
          session.sessionId === 'old' ? { ...session, lastUsedAt: '2026-07-03T00:00:00Z' } : session
        )),
      });
      // react-query notifies observers on a later tick.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(current).toBe('beta');
  });
});
