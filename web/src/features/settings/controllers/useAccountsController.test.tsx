import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AuthStatusSnapshot } from '@cortex-agent/ui-contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LangProvider } from '@/i18n';
import { useAccountsController, type AccountsController } from './useAccountsController';

const STATUS: AuthStatusSnapshot = {
  generatedAt: '2030-01-01T00:00:00.000Z',
  accounts: [],
  piRuntime: { available: true, version: 'test', entry: null, error: null },
};

const adapter = vi.hoisted(() => ({
  status: vi.fn(),
  logout: vi.fn(),
  removeAccount: vi.fn(),
  refreshLogin: vi.fn(),
  syncModels: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    auth: {
      status: {
        queryOptions: (input: unknown) => ({
          queryKey: ['auth.status', input], queryFn: () => adapter.status(input),
        }),
        queryFilter: (input: unknown) => ({ queryKey: ['auth.status', input] }),
      },
      logout: {
        mutationOptions: (options: object) => ({
          ...options, mutationFn: (input: unknown) => adapter.logout(input),
        }),
      },
      removeAccount: {
        mutationOptions: (options: object) => ({
          ...options, mutationFn: (input: unknown) => adapter.removeAccount(input),
        }),
      },
      refreshLogin: {
        mutationOptions: (options: object) => ({
          ...options, mutationFn: (input: unknown) => adapter.refreshLogin(input),
        }),
      },
      syncModels: {
        mutationOptions: (options: object) => ({
          ...options, mutationFn: (input: unknown) => adapter.syncModels(input),
        }),
      },
    },
    system: {
      usageStatus: { queryFilter: (input: unknown) => ({ queryKey: ['system.usageStatus', input] }) },
      rateLimitStatus: { queryFilter: (input: unknown) => ({ queryKey: ['system.rateLimitStatus', input] }) },
    },
    connections: {
      list: { queryFilter: (input: unknown) => ({ queryKey: ['connections.list', input] }) },
    },
    config: {
      get: { queryFilter: (input: unknown) => ({ queryKey: ['config.get', input] }) },
    },
    models: {
      catalog: { queryFilter: (input: unknown) => ({ queryKey: ['models.catalog', input] }) },
    },
  }),
}));

vi.mock('@/design', () => ({
  useToast: () => ({ toast: adapter.toast }),
}));

let controller: AccountsController | null = null;

function Probe() {
  controller = useAccountsController();
  return null;
}

async function mount() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={queryClient}>
        <LangProvider><Probe /></LangProvider>
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => expect(controller?.statusLoading).toBe(false));
  return { queryClient, invalidate, renderer };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  controller = null;
  vi.clearAllMocks();
  adapter.status.mockResolvedValue(STATUS);
  adapter.logout.mockResolvedValue({});
  adapter.syncModels.mockResolvedValue({ configured: true });
});

describe('useAccountsController', () => {

  it('logs out the exact target with a logout-local pending gate, refresh, and toast', async () => {
    const gate = deferred<unknown>();
    adapter.logout.mockReturnValue(gate.promise);
    const mounted = await mount();
    const target = { backend: 'pi' as const, provider: 'openrouter', authType: 'oauth' as const, label: 'OpenRouter' };

    act(() => { controller?.logout(target); });
    await vi.waitFor(() => expect(controller?.logoutPending).toBe(true));
    expect(controller?.syncPending).toBe(false);
    expect(adapter.logout).toHaveBeenCalledWith({ backend: 'pi', provider: 'openrouter', authType: 'oauth' });

    gate.resolve({});
    await vi.waitFor(() => expect(controller?.logoutPending).toBe(false));
    expect(mounted.invalidate.mock.calls.map(call => call[0])).toEqual([
      { queryKey: ['auth.status', {}] },
      { queryKey: ['connections.list', {}] },
      { queryKey: ['config.get', {}] },
      { queryKey: ['models.catalog', {}] },
    ]);
    await vi.waitFor(() => expect(adapter.toast).toHaveBeenCalledWith({ title: 'Logged out of OpenRouter', tone: 'done' }));
    mounted.renderer.unmount();
    mounted.queryClient.clear();
  });

  it('rescans independently and invalidates status, config and the catalog only when models were configured', async () => {
    adapter.syncModels.mockResolvedValueOnce({ configured: false });
    const empty = await mount();

    act(() => { controller?.syncModels(); });
    await vi.waitFor(() => expect(adapter.toast).toHaveBeenCalled());
    expect(adapter.syncModels).toHaveBeenCalledWith({});
    expect(empty.invalidate).not.toHaveBeenCalled();
    empty.renderer.unmount();
    empty.queryClient.clear();

    vi.clearAllMocks();
    adapter.status.mockResolvedValue(STATUS);
    const gate = deferred<{ configured: boolean }>();
    adapter.syncModels.mockReturnValue(gate.promise);
    const configured = await mount();
    act(() => { controller?.syncModels(); });
    await vi.waitFor(() => expect(controller?.syncPending).toBe(true));
    expect(controller?.logoutPending).toBe(false);
    gate.resolve({ configured: true });
    await vi.waitFor(() => expect(controller?.syncPending).toBe(false));

    expect(configured.invalidate.mock.calls.map(call => call[0])).toEqual([
      { queryKey: ['auth.status', {}] },
      { queryKey: ['config.get', {}] },
      { queryKey: ['models.catalog', {}] },
    ]);
    configured.renderer.unmount();
    configured.queryClient.clear();
  });

  it('reports operation-specific failures without invalidating successful snapshots', async () => {
    adapter.logout.mockRejectedValue(new Error('logout denied'));
    adapter.syncModels.mockRejectedValue(new Error('scan denied'));
    const mounted = await mount();

    act(() => {
      controller?.logout({ backend: 'claude', provider: 'anthropic', authType: 'api_key' });
      controller?.syncModels();
    });
    await vi.waitFor(() => expect(adapter.toast).toHaveBeenCalledTimes(2));

    expect(mounted.invalidate).not.toHaveBeenCalled();
    mounted.renderer.unmount();
    mounted.queryClient.clear();
  });
});
