import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import type { SessionWindowCache } from '@/features/projects/session-window-cache';

const harness = vi.hoisted(() => ({
  eventTypes: [] as readonly string[],
  liveHandler: null as null | ((event: { type: string; payload?: unknown }) => void),
  reconnectEpoch: 0,
}));

vi.mock('@/lib/trpc', () => {
  const proc = (name: string) => ({
    queryKey: (input?: unknown) => (input === undefined ? [name] : [name, input]),
    queryFilter: () => ({ queryKey: [name] }),
  });
  const trpc = {
    sessions: { window: proc('sessions.window'), list: proc('sessions.list'), get: proc('sessions.get'), search: proc('sessions.search') },
    projects: { list: proc('projects.list') },
  };
  return { useTRPC: () => trpc };
});

vi.mock('@/features/live/LiveEventsProvider', () => ({
  useLiveEvents: (types: readonly string[], handler: (event: { type: string }) => void) => {
    harness.eventTypes = types;
    harness.liveHandler = handler;
  },
  useLiveConnection: () => ({ reconnectEpoch: harness.reconnectEpoch }),
}));

import { useSessionsLiveSync } from './useSessionsLiveSync';

function row(sessionId: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { sessionId, projectId: 'p', origin: 'direct', running: false, backgroundRunning: false, todos: null, contextUsage: null, ...extra } as SessionInfo;
}

function windowCache(direct: SessionInfo[]): SessionWindowCache {
  return { direct, scheduled: [], counts: {}, fullProjects: [], include: [], depth: {}, complete: false };
}

function Probe(): null {
  useSessionsLiveSync();
  return null;
}

let mounted: ReactTestRenderer | null = null;
let client: QueryClient;
let invalidated: string[];

function mount(): void {
  act(() => {
    mounted = create(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
  });
}

function emit(type: string, payload: unknown): void {
  act(() => harness.liveHandler?.({ type, payload }));
}

const windowRows = () => client.getQueryData<SessionWindowCache>(['sessions.window', {}])?.direct ?? [];

beforeEach(() => {
  vi.useFakeTimers();
  harness.reconnectEpoch = 0;
  client = new QueryClient();
  client.setQueryData(['sessions.window', {}], windowCache([row('a'), row('b')]));
  client.setQueryData(['sessions.list', { boardId: 'b1' }], [row('a')]);
  invalidated = [];
  vi.spyOn(client, 'invalidateQueries').mockImplementation(async (filters) => {
    invalidated.push(String((filters as { queryKey: string[] }).queryKey[0]));
  });
  mount();
});

afterEach(() => {
  if (mounted) act(() => mounted?.unmount());
  mounted = null;
  vi.useRealTimers();
});

describe('useSessionsLiveSync', () => {
  it('writes context use and task lists into every cached row without refetching', () => {
    const usage = { usedTokens: 10, contextWindow: 100, percent: 10, accuracy: 'exact', updatedAt: 't' };
    emit('session.context-usage', { sessionId: 'a', ...usage });
    const snapshot = { items: [], total: 0, completed: 0, updatedAt: 1, activeLabel: null };
    emit('session.todos', { sessionId: 'b', snapshot });

    expect(windowRows().find((s) => s.sessionId === 'a')?.contextUsage).toEqual(usage);
    expect(windowRows().find((s) => s.sessionId === 'b')?.todos).toMatchObject({ total: 0 });
    expect(client.getQueryData<SessionInfo[]>(['sessions.list', { boardId: 'b1' }])?.[0].contextUsage).toEqual(usage);
    expect(invalidated).toEqual([]);
  });

  it('sets the running dot at once and refreshes the lists at most once per interval', () => {
    emit('session.status', { sessionId: 'a', running: true, backgroundRunning: false });
    expect(windowRows()[0].running).toBe(true);
    expect(invalidated).toEqual(['sessions.window', 'sessions.list', 'sessions.get']);

    emit('session.status', { sessionId: 'b', running: true });
    emit('session.status', { sessionId: 'a', running: false });
    expect(invalidated).toHaveLength(3);

    act(() => { vi.advanceTimersByTime(2_000); });
    expect(invalidated).toHaveLength(6);
  });

  it('drops deleted sessions from the cache', () => {
    emit('session.deleted', { sessionIds: ['a'], projectId: 'p' });
    expect(windowRows().map((s) => s.sessionId)).toEqual(['b']);
    expect(invalidated).toEqual([]);
  });

  it('refreshes the lists and the projects when a project is deleted elsewhere', () => {
    expect(harness.eventTypes).toEqual(expect.arrayContaining(['session.deleted', 'project.deleted']));
    emit('project.deleted', { projectId: 'p' });
    expect(invalidated).toEqual(expect.arrayContaining(['sessions.window', 'projects.list']));
  });

  it('refetches only the projects when the set of projects changes', () => {
    expect(harness.eventTypes).toContain('projects.changed');
    emit('projects.changed', {});
    expect(invalidated).toEqual(['projects.list']);
  });

  it('takes a fresh snapshot after the live stream reconnects', () => {
    harness.reconnectEpoch = 1;
    act(() => {
      mounted?.update(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
    });
    expect(invalidated).toEqual(['sessions.window', 'sessions.list', 'sessions.get']);
  });
});
