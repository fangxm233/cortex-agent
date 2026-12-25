import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  data: { page: { hasMore: true, startRow: 200 }, cursor: 'c1', rows: [] } as unknown,
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: vi.fn(),
  useQueryClient: () => ({ getQueryData: () => h.data, setQueryData: vi.fn(), invalidateQueries: vi.fn() }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({ sessions: { transcript: { queryKey: () => ['t'], queryFilter: () => ({}) } } }),
  useTRPCClient: () => ({ sessions: { transcript: { query: h.query } } }),
}));

import { useOlderTranscript, type OlderTranscript } from './useTranscriptQuery';

describe('useOlderTranscript', () => {
  it('reports a failed older page and waits for a retry instead of asking on every scroll', async () => {
    let older!: OlderTranscript;
    function Probe() { older = useOlderTranscript('s1', h.data as never); return null; }
    act(() => { create(<Probe />); });
    h.query.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { older.loadOlder(); });
    expect(older.olderState).toBe('error');
    await act(async () => { older.loadOlder(); });
    expect(h.query).toHaveBeenCalledTimes(1);

    let finish!: (value: unknown) => void;
    h.query.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    act(() => { older.retryOlder(); });
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(older.olderState).toBe('loading');
    await act(async () => { finish({ rows: [] }); });
    expect(older.olderState).toBeNull();
  });
});
