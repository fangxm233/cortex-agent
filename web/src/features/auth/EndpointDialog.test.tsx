import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LangProvider } from '@/i18n';

const harness = vi.hoisted(() => ({
  endpoint: null as null | Record<string, unknown>,
  writes: [] as Array<{ op: string; input: unknown }>,
  toasts: [] as unknown[],
  mobile: false,
}));

vi.mock('@/design', () => ({
  Modal: (props: any) => (props.open
    ? <div data-modal><h1>{props.title}</h1>{props.children}<footer>{props.footer}</footer></div>
    : null),
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  MBottomSheet: ({ children }: any) => <div data-sheet>{children}</div>,
  Select: () => null,
  useToast: () => ({ toast: (value: unknown) => harness.toasts.push(value) }),
}));
vi.mock('@/design/MSelect', () => ({ MSelect: () => null }));
vi.mock('@/lib/use-mobile-layout', () => ({ useMobileLayout: () => harness.mobile }));
vi.mock('@/lib/external-navigation', () => ({ openExternalUrl: async () => {} }));

vi.mock('@/lib/trpc', () => {
  const query = (kind: string) => ({
    queryOptions: (input: unknown) => ({ __kind: kind, input }),
    queryFilter: () => ({ __kind: kind }),
  });
  const client = {
    connections: {
      upsert: { mutate: async (input: unknown) => { harness.writes.push({ op: 'upsert', input }); return { connection: null }; } },
      remove: { mutate: async (input: unknown) => { harness.writes.push({ op: 'remove', input }); return { removed: true }; } },
    },
  };
  return {
    useTRPCClient: () => client,
    useTRPC: () => ({
      auth: { status: query('auth.status') },
      connections: { list: query('connections.list'), endpoint: query('connections.endpoint') },
      models: { catalog: query('models.catalog') },
    }),
    trpcErrorCode: () => null,
  };
});

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: (options: any) => ({
    data: options.__kind === 'auth.status'
      ? { accounts: [{ backend: 'pi', provider: 'openai', connection: null, label: 'OpenAI' }] }
      : harness.endpoint ?? undefined,
  }),
  useQueryClient: () => ({ invalidateQueries: () => undefined }),
}));

import { EndpointDialog } from './EndpointDialog';

const OPENAI = {
  provider: 'openai', defaultBaseUrl: 'https://api.openai.com/v1', baseUrl: null, overrideKeyed: false, editable: true,
};

function mount(onClose = () => {}): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(<LangProvider><EndpointDialog open provider="openai" onClose={onClose} /></LangProvider>); });
  return renderer;
}

const byProps = (renderer: ReactTestRenderer, props: Record<string, unknown>) => renderer.root.findByProps(props);

beforeEach(() => {
  harness.endpoint = OPENAI;
  harness.writes = [];
  harness.toasts = [];
  harness.mobile = false;
});

describe('EndpointDialog', () => {
  it('edits a signed-in provider\'s endpoint and saves it as the provider\'s override', async () => {
    let closed = 0;
    const renderer = mount(() => { closed += 1; });
    expect(renderer.root.findByType('h1').props.children).toBe('OpenAI endpoint');
    expect(byProps(renderer, { 'data-endpoint-input': true }).props.value).toBe('https://api.openai.com/v1');
    expect(byProps(renderer, { 'data-action': 'endpoint-save' }).props.disabled).toBe(true);

    act(() => { byProps(renderer, { 'data-endpoint-input': true }).props.onChange({ target: { value: 'https://relay.example/v1' } }); });
    expect(byProps(renderer, { 'data-action': 'endpoint-save' }).props.disabled).toBe(false);
    await act(async () => { byProps(renderer, { 'data-action': 'endpoint-save' }).props.onClick(); });

    expect(harness.writes).toEqual([
      { op: 'upsert', input: { kind: 'pi-override', provider: 'openai', baseUrl: 'https://relay.example/v1' } },
    ]);
    expect(harness.toasts).toEqual([{ title: 'Endpoint saved', tone: 'done' }]);
    expect(closed).toBe(1);
  });

  it('sends a custom provider to Connections instead of editing it here', () => {
    harness.endpoint = { ...OPENAI, editable: false, defaultBaseUrl: null, baseUrl: 'http://127.0.0.1:8100' };
    const renderer = mount();
    expect(byProps(renderer, { 'data-endpoint-not-editable': true })).toBeTruthy();
    expect(renderer.root.findAll(node => node.props['data-action'] === 'endpoint-save')).toHaveLength(0);
  });

  it('opens as a bottom sheet on a phone', () => {
    harness.mobile = true;
    const renderer = mount();
    expect(renderer.root.findAll(node => node.props['data-sheet'])).not.toHaveLength(0);
    expect(byProps(renderer, { 'data-endpoint-input': true }).props.autoFocus).toBeUndefined();
  });
});
