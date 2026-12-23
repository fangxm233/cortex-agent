import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  window: { data: undefined as unknown, isLoading: true, isError: false, refetch: vi.fn() },
  ensureProject: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: {},
  useQuery: () => ({ data: undefined }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({ sessions: { search: { queryOptions: () => ({}) } } }),
}));
vi.mock('@/features/projects/useProjectSessions', () => ({
  useSessionWindow: () => h.window,
  useSessionLoaders: () => ({ ensureProject: h.ensureProject }),
}));
vi.mock('@/design/Toast', () => ({ useToastOptional: () => ({ toast: h.toast }) }));
vi.mock('@/i18n', () => ({ useVocab: () => new Proxy({}, { get: (_t, key) => String(key) }) }));

import { useRailSessions, type RailSessions } from './useRailSessions';

function mount(): RailSessions {
  let out!: RailSessions;
  function Probe() { out = useRailSessions(''); return null; }
  act(() => { create(<Probe />); });
  return out;
}

beforeEach(() => {
  h.window = { data: undefined, isLoading: true, isError: false, refetch: vi.fn() };
  h.toast.mockReset();
  h.ensureProject.mockReset();
});

describe('useRailSessions', () => {
  it('tells loading from failed from loaded', () => {
    expect(mount()).toMatchObject({ loading: true, failed: false });
    h.window = { data: undefined, isLoading: false, isError: true, refetch: vi.fn() };
    const failed = mount();
    expect(failed).toMatchObject({ loading: false, failed: true });
    failed.retry();
    expect(h.window.refetch).toHaveBeenCalled();
    h.window = { data: { direct: [], scheduled: [], counts: {}, fullProjects: [], complete: true }, isLoading: false, isError: true, refetch: vi.fn() };
    expect(mount()).toMatchObject({ loading: false, failed: false });
  });

  it('reports a project that fails to load whole', async () => {
    h.ensureProject.mockRejectedValue(new Error('timeout'));
    const rail = mount();
    await act(async () => { rail.loadProject('p1'); });
    expect(h.toast).toHaveBeenCalledWith({ title: 'wbProjectLoadFailed', description: 'timeout', tone: 'failed' });
  });
});
