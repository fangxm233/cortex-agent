import { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthStatusSnapshot,
  ConfigSnapshot,
  EnvironmentDetail,
  EnvironmentEntry,
} from '@cortex-agent/ui-contract';
import { LangProvider } from '@/i18n';
import { ThemeProvider } from '@/theme';

vi.mock('@radix-ui/react-dialog', async importOriginal => ({
  ...await importOriginal<typeof import('@radix-ui/react-dialog')>(),
  Root: ({ open, children, onOpenChange }: any) => open ? <div data-settings-root data-on-open-change={onOpenChange}>{children}</div> : null,
  Portal: ({ children }: any) => <>{children}</>,
  Overlay: () => <div />,
  Content: ({ children, ...props }: any) => <div data-settings-dialog {...props}>{children}</div>,
  Title: ({ children }: any) => <h1>{children}</h1>,
}));

vi.mock('@/features/auth/LoginFlowModal', () => ({
  LoginFlowModal: ({ open, target }: any) => open ? <div data-login-flow-dialog data-target={JSON.stringify(target)} /> : null,
}));

vi.mock('@/design', async importOriginal => ({
  ...await importOriginal<typeof import('@/design')>(),
  useToast: () => ({ toast: () => {} }),
}));

vi.mock('@/lib/trpc', () => {
  const query = (kind: string) => ({
    queryOptions: () => ({ __kind: kind }),
    queryFilter: () => ({ __kind: kind }),
  });
  const mutation = (kind: string) => ({ mutationOptions: (options: object) => ({ __kind: kind, ...options }) });
  return { useTRPC: () => ({
    config: { get: query('config.get'), set: mutation('config.set') },
    cost: { summary: query('cost.summary') },
    environments: {
      list: query('environments.list'),
      get: query('environments.get'),
      validate: mutation('environments.validate'),
      save: mutation('environments.save'),
      delete: mutation('environments.delete'),
    },
    approvals: { request: mutation('approvals.request') },
    system: {
      usageStatus: query('system.usageStatus'),
      refreshUsage: mutation('system.refreshUsage'),
    },
    models: {
      catalog: query('models.catalog'),
      setDefault: mutation('models.setDefault'),
      favorites: { add: mutation('models.favorites.add'), remove: mutation('models.favorites.remove') },
    },
    auth: {
      status: query('auth.status'),
      logout: mutation('auth.logout'),
      removeAccount: mutation('auth.removeAccount'),
      refreshLogin: mutation('auth.refreshLogin'),
      syncModels: mutation('auth.syncModels'),
    },
    connections: {
      list: query('connections.list'),
      upsert: mutation('connections.upsert'),
      remove: mutation('connections.remove'),
    },
  }) };
});

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: (options: any) => {
    return {
      data: options.__kind === 'config.get'
        ? snapshot
        : options.__kind === 'environments.list'
          ? environmentEntries
          : options.__kind === 'environments.get'
            ? environmentDetail
            : options.__kind === 'auth.status'
              ? authStatus
              : options.__kind === 'connections.list' || options.__kind === 'system.usageStatus'
                ? []
                : undefined,
      isLoading: false,
      isError: false,
      error: null,
    };
  },
  useMutation: () => ({ mutate: () => {}, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: () => {} }),
}));

import { LoginFlowProvider } from '@/features/auth/LoginFlowProvider';
import { SettingsModal } from './SettingsModal';
import { markSelectOutsideInteraction } from '@/design/select-outside-interaction';

const snapshot: ConfigSnapshot = {
  budget: null,
  models: { default: null, favorites: [], memory: {} }, selectionDefault: null,
  machines: [],
  mcp: null,
  hooks: [],
  env: [],
};

const authStatus: AuthStatusSnapshot = {
  generatedAt: '2030-01-01T00:00:00.000Z',
  accounts: [{
    backend: 'claude', provider: 'anthropic', label: 'Anthropic', connection: null, isDefault: true, identity: null,
    capabilities: ['api_key', 'oauth'], authType: null, state: 'logged-out', source: null,
    expiresAt: null, refreshExpiresAt: null, inUse: true, credentials: [],
  }],
  piRuntime: { available: true, version: 'test', entry: null, error: null },
};

const environmentEntries: EnvironmentEntry[] = [{
  name: 'main',
  description: 'general work',
  body: { name: 'main' },
  valid: true,
  errorCount: 0,
  origin: 'custom',
}];

const environmentDetail: EnvironmentDetail = {
  ...environmentEntries[0],
  filePath: '/tmp/main.json',
  sha256: 'a'.repeat(64),
  errors: [],
  warnings: [],
  systemPrompt: { kind: 'none', file: null, text: '', sharedWith: [], defaultText: null },
};

function SettingsHarness() {
  const [open, setOpen] = useState(true);
  return (
    <LangProvider>
      <ThemeProvider>
        <LoginFlowProvider>
          <SettingsModal open={open} onClose={() => setOpen(false)} />
        </LoginFlowProvider>
      </ThemeProvider>
    </LangProvider>
  );
}

// Exercise Settings' actual Content callback; model only Radix's default-dismiss boundary.
function dispatchSettingsOutside(renderer: ReactTestRenderer, originalEvent: Event): Event {
  const outside = Object.assign(new Event('pointerDownOutside', { cancelable: true }), {
    detail: { originalEvent },
  });
  act(() => {
    renderer.root.findByProps({ 'data-settings-dialog': true }).props.onPointerDownOutside(outside);
    if (!outside.defaultPrevented) {
      renderer.root.findByProps({ 'data-settings-root': true }).props['data-on-open-change'](false);
    }
  });
  return outside;
}

describe('Settings outside dismissal', () => {
  it('guards the same Select gesture repeatedly but closes on the next independent one', () => {
    const renderer = create(<SettingsHarness />);
    const originalEvent = new Event('pointerdown', { cancelable: true });
    markSelectOutsideInteraction({ detail: { originalEvent }, preventDefault: vi.fn() });
    expect(dispatchSettingsOutside(renderer, originalEvent).defaultPrevented).toBe(true);
    expect(dispatchSettingsOutside(renderer, originalEvent).defaultPrevented).toBe(true);
    expect(renderer.root.findAllByProps({ 'data-settings-dialog': true })).toHaveLength(1);
    expect(originalEvent.defaultPrevented).toBe(false);

    expect(dispatchSettingsOutside(renderer, new Event('pointerdown')).defaultPrevented).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-settings-dialog': true })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('allows an ordinary outside gesture without a Select mark', () => {
    const renderer = create(<SettingsHarness />);
    expect(dispatchSettingsOutside(renderer, new Event('pointerdown')).defaultPrevented).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-settings-dialog': true })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('leaves Escape and right-click filtering to Radix', () => {
    const renderer = create(<SettingsHarness />);
    const content = renderer.root.findByProps({ 'data-settings-dialog': true });
    expect(content.props.onEscapeKeyDown).toBeUndefined();
    expect(content.props.onInteractOutside).toBeUndefined();
    act(() => { renderer.root.findByProps({ 'data-settings-root': true }).props['data-on-open-change'](false); });
    expect(renderer.root.findAllByProps({ 'data-settings-dialog': true })).toHaveLength(0);
    act(() => renderer.unmount());
  });
});

describe('desktop authentication settings entry', () => {
  it('opens the shared LoginFlow dialog over Settings and keeps Settings open', () => {
    const renderer = create(<SettingsHarness />);
    act(() => { renderer.root.findByProps({ 'data-settings-nav': 'accounts' }).props.onClick(); });
    const login = renderer.root.findAll(node => (
      node.type === 'button'
      && node.props['data-provider'] === 'anthropic'
      && node.props['data-auth-action'] === 'login'
      && node.props['data-auth-type'] === 'oauth'
    ))[0];
    act(() => { login?.props.onClick(); });

    expect(renderer.root.findAllByProps({ 'data-settings-dialog': true })).toHaveLength(1);
    const dialog = renderer.root.findByProps({ 'data-login-flow-dialog': true });
    expect(JSON.parse(dialog.props['data-target'])).toEqual({
      backend: 'claude', provider: 'anthropic', authType: 'oauth', label: 'Claude Code',
    });
  });
});
