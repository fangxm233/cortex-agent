import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FsListing } from '@cortex-agent/ui-contract';

const fsList = vi.hoisted(() => vi.fn());
const touchRecent = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    fs: {
      list: { queryOptions: (input: object) => ({ queryKey: ['fs.list', input], queryFn: () => fsList(input) }) },
      recent: { queryOptions: () => ({ queryKey: ['fs.recent'], queryFn: () => [] }), queryKey: () => ['fs.recent'] },
      touchRecent: { mutationOptions: (options: object) => ({ ...options, mutationFn: touchRecent }) },
    },
    machines: { list: { queryOptions: () => ({ queryKey: ['machines.list'], queryFn: () => [{ name: 'gpu-box', online: true }] }) } },
  }),
}));

import { usePathPicker, PATH_LIST_DEBOUNCE_MS, type PathPicker } from './usePathPicker';
import { usePathBrowser, type PathBrowser } from './usePathBrowser';
import { parsePathQuery } from './path-picker';

const listing = (path: string): FsListing => ({
  path, parent: '/', truncated: false, entries: [{ name: 'nimbus', kind: 'dir' }, { name: 'notes.md', kind: 'file' }],
});

let renderer: ReactTestRenderer;
let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fsList.mockImplementation(async (input: { path: string }) => listing(input.path === '~/' ? '/home/u' : input.path.replace(/\/$/, '')));
});
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  fsList.mockReset();
  touchRecent.mockReset();
});

function Probe<T>({ use, out }: { use: () => T; out: { current: T | null } }): null {
  out.current = use();
  return null;
}

function mount<T>(use: () => T): { current: T | null } {
  const out: { current: T | null } = { current: null };
  act(() => { renderer = create(<QueryClientProvider client={client}><Probe use={use} out={out} /></QueryClientProvider>); });
  return out;
}

async function settle(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe('usePathPicker', () => {
  it('lists a folder only after typing rests, then serves it from the cache', async () => {
    let query: string | null = null;
    const use = () => usePathPicker(query === null ? null : parsePathQuery(query));
    const out = mount<PathPicker>(use);
    query = '/srv/n';
    act(() => renderer.update(<QueryClientProvider client={client}><Probe use={use} out={out} /></QueryClientProvider>));
    expect(out.current!.loading).toBe(true);
    await settle(PATH_LIST_DEBOUNCE_MS - 50);
    expect(fsList).not.toHaveBeenCalled();
    await settle(60);
    await settle(10);
    expect(fsList).toHaveBeenCalledTimes(1);
    expect(fsList).toHaveBeenCalledWith({ path: '/srv/', showHidden: false });
    expect(out.current!.suggestions.map((row) => row.label)).toEqual(['nimbus', 'notes.md']);
    expect(out.current!.devices).toEqual(['gpu-box']);

    query = '/opt/';
    act(() => renderer.update(<QueryClientProvider client={client}><Probe use={use} out={out} /></QueryClientProvider>));
    await settle(PATH_LIST_DEBOUNCE_MS + 10);
    query = '/srv/no';
    act(() => renderer.update(<QueryClientProvider client={client}><Probe use={use} out={out} /></QueryClientProvider>));
    expect(out.current!.suggestions.map((row) => row.label)).toEqual(['notes.md']);
    expect(fsList).toHaveBeenCalledTimes(2);
  });

  it('reports a folder that cannot be listed', async () => {
    fsList.mockRejectedValue(new Error('device gpu-box is offline'));
    const out = mount<PathPicker>(() => usePathPicker(parsePathQuery('gpu-box:/data/')));
    await settle(PATH_LIST_DEBOUNCE_MS + 10);
    expect(out.current!.error).toBe('device gpu-box is offline');
    expect(out.current!.loading).toBe(false);
  });

  it('fetches nothing while closed', async () => {
    mount<PathPicker>(() => usePathPicker(null));
    await settle(PATH_LIST_DEBOUNCE_MS + 10);
    expect(fsList).not.toHaveBeenCalled();
  });
});

describe('usePathBrowser', () => {
  it('starts at home, opens folders by their absolute path, and takes the shown folder', async () => {
    touchRecent.mockResolvedValue([]);
    const out = mount<PathBrowser>(() => usePathBrowser());
    await settle(PATH_LIST_DEBOUNCE_MS + 10);
    expect(out.current!.listing?.path).toBe('/home/u');
    act(() => out.current!.open(out.current!.rows[0]));
    expect(out.current!.input).toBe('/home/u/nimbus/');
    act(() => out.current!.setInput('gpu-box:/data/'));
    expect(out.current!.device).toBe('gpu-box');
    expect(out.current!.input).toBe('/data/');
    await settle(PATH_LIST_DEBOUNCE_MS + 10);
    await settle(10);
    let picked: ReturnType<PathBrowser['pick']> = null;
    act(() => { picked = out.current!.pick(); });
    expect(picked).toEqual({ device: 'gpu-box', path: '/data', kind: 'dir' });
    await settle(0);
    expect(touchRecent.mock.calls[0][0]).toEqual({ device: 'gpu-box', path: '/data', kind: 'dir' });
    act(() => out.current!.setDevice(undefined));
    expect(out.current!.input).toBe('~/');
  });
});
