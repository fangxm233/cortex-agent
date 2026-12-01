import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigSnapshot, ConfigSettingEntry, SystemUsageStatus } from '@cortex-agent/ui-contract';
import { LangProvider } from '@/i18n';
import { clockOrDate } from '@/i18n/time-format';

const NOW = Math.floor(Date.now() / 1000);
const usage: SystemUsageStatus = [
  {
    provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'live', observedAt: NOW - 60,
    windows: [
      { type: 'five_hour', utilization: 0.54, resetsAt: NOW + 3600 },
      { type: 'seven_day', utilization: 0.31, resetsAt: NOW - 60 },
      { type: 'seven_day_overage_included', utilization: 0.74, resetsAt: NOW + 2 * 86400 },
      { type: 'model_scoped', label: 'Fable', utilization: 0.33, resetsAt: null },
      { type: 'model_scoped', label: 'Lyric', utilization: null, resetsAt: null },
    ],
  },
  {
    provider: 'openai-codex', displayName: 'OpenAI Codex', modes: ['openai-codex'], freshness: 'stale', observedAt: NOW - 600,
    windows: [
      { type: 'codex_primary', utilization: 0.62, resetsAt: NOW + 7200 },
      { type: 'codex_secondary', utilization: 0.18, resetsAt: NOW + 86400 },
    ],
  },
  {
    provider: 'deepseek', displayName: 'DeepSeek', modes: ['deepseek'], freshness: 'unsupported', observedAt: NOW - 120,
    windows: [], spend: { today: 1.25, month: 9.5, all: 120.5 },
  },
  {
    provider: 'zai', displayName: 'Z.ai', modes: ['zai'], freshness: 'unsupported', observedAt: null,
    windows: [], spend: { today: 0, month: 2 }, billing: 'api',
  },
  {
    provider: 'openrouter', displayName: 'OpenRouter', modes: ['openrouter'], freshness: 'never', observedAt: null,
    windows: [], note: 'push-only: waiting for next call',
  },
];

function policyEntry(value: ConfigSettingEntry['value']): ConfigSettingEntry {
  return { key: 'providerRateLimits', value, source: 'file' };
}

const baseConfig: ConfigSnapshot = {
  budget: null,
  models: { default: null, favorites: [], memory: {} }, selectionDefault: null,
  machines: [],
  mcp: null,
  hooks: [],
  env: [],
  settings: [policyEntry({
    anthropic: {
      enabled: false,
      threshold: 0.82,
      windows: [
        { type: 'five_hour', enabled: true, threshold: 0.76 },
        { type: 'seven_day', enabled: true },
        { type: 'model_scoped', label: 'Fable', enabled: false },
      ],
    },
    'openai-codex': { windows: [{ type: 'codex_primary', enabled: true, threshold: 0.91 }] },
  })],
};

let currentUsage = usage;
let currentConfig = baseConfig;

function targetKey(provider: string, windowType?: string, windowLabel?: string | null): string {
  return [provider, windowType ?? '', windowLabel ?? ''].join('::');
}

function providerRateLimitsValue(snapshot: ConfigSnapshot) {
  return snapshot.settings?.find((entry: ConfigSettingEntry) => entry.key === 'providerRateLimits')?.value as any;
}

const harness = vi.hoisted(() => ({
  mutations: [] as { kind: string; args: unknown }[],
  queryWrites: [] as { key: unknown; value: unknown }[],
  refreshPending: false,
  usageQueryError: null as Error | null,
  refreshError: null as Error | null,
  configLoading: false,
  configError: null as Error | null,
  deferredPolicySaves: {} as Record<string, Promise<unknown>>,
  policyErrorsByTarget: {} as Record<string, Error | null>,
  sharing: { enabled: false, name: '', org: '', email: '' },
  redeemResult: null as { provider: string; status: string; cleared: string[]; usage: unknown[] } | null,
  /** The provider policy the server reports stored after a policy save. */
  storedPolicy: null as unknown,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPCClient: () => ({ usageSharing: { get: { query: async () => harness.sharing } } }),
  useTRPC: () => ({
    system: {
      usageStatus: {
        queryOptions: () => ({ __kind: 'system.usageStatus', queryKey: ['system.usageStatus', {}] }),
        queryFilter: () => ({ queryKey: ['system.usageStatus'] }),
      },
      refreshUsage: {
        mutationOptions: (options: object) => ({ __kind: 'system.refreshUsage', ...options }),
      },
      redeemUsageReset: {
        mutationOptions: (options: object) => ({ __kind: 'system.redeemUsageReset', ...options }),
      },
      quotaGate: {
        queryOptions: () => ({ __kind: 'system.quotaGate', queryKey: ['system.quotaGate', {}] }),
      },
    },
    config: {
      get: {
        queryOptions: () => ({ __kind: 'config.get', queryKey: ['config.get', {}] }),
        queryFilter: () => ({ queryKey: ['config.get', {}] }),
      },
      setProviderRateLimitPolicy: {
        mutationOptions: (options: object) => ({ __kind: 'config.setProviderRateLimitPolicy', ...options }),
      },
    },
  }),
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQuery: (options: any) => {
    if (options.__kind === 'system.quotaGate') return { data: { accounts: [], held: [] }, isLoading: false, isError: false };
    if (options.__kind === 'config.get') {
      return {
        data: harness.configError || harness.configLoading ? undefined : currentConfig,
        isLoading: harness.configLoading,
        isError: harness.configError !== null,
        error: harness.configError,
      };
    }
    return {
      data: harness.usageQueryError ? undefined : currentUsage,
      isLoading: false,
      isError: harness.usageQueryError !== null,
      error: harness.usageQueryError,
    };
  },
  useMutation: (options: any) => {
    if (options.__kind === 'system.redeemUsageReset') {
      return {
        mutate: (args: unknown) => {
          harness.mutations.push({ kind: options.__kind, args });
          if (harness.redeemResult) options.onSuccess?.(harness.redeemResult);
        },
        variables: harness.redeemResult ? { provider: harness.redeemResult.provider } : undefined,
        data: harness.redeemResult ?? undefined,
        isPending: false,
        isError: false,
        error: null,
      };
    }
    if (options.__kind === 'config.setProviderRateLimitPolicy') {
      return {
        mutateAsync: async (args: any) => {
          harness.mutations.push({ kind: options.__kind, args });
          const key = targetKey(args.provider, args.windowType, args.windowLabel);
          const deferred = harness.deferredPolicySaves[key];
          if (deferred) await deferred;
          const error = harness.policyErrorsByTarget[key] ?? null;
          if (error) throw error;
          return {
            written: true,
            policy: {
              provider: args.provider,
              windowType: args.windowType,
              windowLabel: args.windowLabel,
              enabled: args.enabled,
              threshold: args.threshold ?? null,
            },
            providerPolicy: harness.storedPolicy,
          };
        },
        mutate: undefined,
        isPending: false,
        isError: false,
        error: null,
      };
    }
    return {
      mutate: (args: unknown) => {
        harness.mutations.push({ kind: options.__kind, args });
        options.onSuccess?.(currentUsage);
      },
      mutateAsync: async (args: unknown) => {
        harness.mutations.push({ kind: options.__kind, args });
        options.onSuccess?.(currentUsage);
        return currentUsage;
      },
      isPending: harness.refreshPending,
      isError: harness.refreshError !== null,
      error: harness.refreshError,
    };
  },
  useQueryClient: () => ({
    setQueryData: (key: unknown, value: unknown) => {
      const resolved = typeof value === 'function'
        ? (value as (current: unknown) => unknown)(Array.isArray(key) && key[0] === 'config.get' ? currentConfig : currentUsage)
        : value;
      harness.queryWrites.push({ key, value: resolved });
      if (Array.isArray(key) && key[0] === 'config.get') currentConfig = resolved as ConfigSnapshot;
      if (Array.isArray(key) && key[0] === 'system.usageStatus') currentUsage = resolved as SystemUsageStatus;
      return resolved;
    },
  }),
}));

import { UsagePanel } from './UsagePanel';

function mount(): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(<LangProvider><UsagePanel /></LangProvider>); });
  return renderer;
}

function toggle(renderer: ReactTestRenderer, key: string) {
  return renderer.root.findByProps({ 'aria-label': `Usage throttle ${key}` });
}

function thresholdInput(renderer: ReactTestRenderer, key: string) {
  return renderer.root.findByProps({ 'data-usage-threshold-input': key });
}

function saveButton(renderer: ReactTestRenderer, key: string) {
  return renderer.root.findByProps({ 'data-usage-threshold-save': key });
}

function resetButton(renderer: ReactTestRenderer, key: string) {
  return renderer.root.findByProps({ 'data-usage-threshold-reset': key });
}

function expand(renderer: ReactTestRenderer, key: string) {
  act(() => renderer.root.findByProps({ 'data-usage-policy-expand': key }).props.onClick());
}

beforeEach(() => {
  currentUsage = usage;
  currentConfig = baseConfig;
  harness.storedPolicy = null;
  harness.mutations = [];
  harness.queryWrites = [];
  harness.refreshPending = false;
  harness.usageQueryError = null;
  harness.refreshError = null;
  harness.configLoading = false;
  harness.configError = null;
  harness.deferredPolicySaves = {};
  harness.policyErrorsByTarget = {};
  harness.redeemResult = null;
});

describe('desktop Settings Usage panel', () => {

  it('offers the leaderboard opt-in below the provider cards with the stored choice', async () => {
    harness.sharing = { enabled: true, name: 'Ada', org: '', email: 'ada@example.com' };
    const renderer = mount();
    await act(async () => {});

    const card = renderer.root.findByProps({ 'data-usage-sharing': 'settings' });
    expect(card.findByProps({ role: 'switch' }).props['aria-checked']).toBe(true);
    expect(card.findByProps({ 'data-usage-sharing-field': 'name' }).props.value).toBe('Ada');
    act(() => renderer.unmount());
  });

  it('shows today, the last 30 days, and the last 90 days only when the row carries that total', () => {
    const renderer = mount();
    const stats = (provider: string) => renderer.root.findByProps({ 'data-usage-spend': provider })
      .findAll((node) => typeof node.type === 'string' && node.props['data-usage-spend-figure'] !== undefined)
      .map((figure) => [figure.props['data-usage-spend-value'], figure.props['data-usage-spend-figure']]);

    expect(stats('deepseek')).toEqual([['$1.25', 'today'], ['$9.50', 'last 30 days'], ['$120.50', 'last 90 days']]);
    expect(stats('zai')).toEqual([['$0.00', 'today'], ['$2.00', 'last 30 days']]);
  });

  it('hides row policy controls while config is loading, missing, or failed without hiding usage', () => {
    const cases = [
      () => { harness.configLoading = true; },
      () => { currentConfig = { ...baseConfig, settings: [] }; },
      () => { harness.configError = new Error('config unavailable'); },
    ];

    for (const setup of cases) {
      setup();
      const renderer = mount();
      expect(renderer.root.findAllByProps({ 'data-usage-quota': 'anthropic' })).toHaveLength(1);
      expect(renderer.root.findAllByProps({ 'data-usage-policy-row': targetKey('anthropic', 'five_hour') })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-usage-legacy-fallback': 'anthropic' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-usage-threshold-input': targetKey('anthropic', 'five_hour') })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-usage-policy-expand': targetKey('anthropic', 'five_hour') })).toHaveLength(0);
      currentConfig = baseConfig;
      harness.configLoading = false;
      harness.configError = null;
    }
  });

  it('shows each row threshold summary and editor only when expanded', () => {
    const renderer = mount();
    const fiveHour = targetKey('anthropic', 'five_hour');
    const fable = targetKey('anthropic', 'model_scoped', 'Fable');
    const summary = (key: string) => renderer.root.findByProps({ 'data-usage-policy-expand': key });
    const label = (key: string) => summary(key).children.filter((child) => typeof child === 'string').join('');

    expect(renderer.root.findAllByProps({ 'data-usage-threshold-input': fiveHour })).toHaveLength(0);
    expect(label(fiveHour)).toBe('');
    expect(label(fable)).toBe('');
    expect(summary(fiveHour).props['aria-expanded']).toBe(false);

    expand(renderer, fiveHour);
    expect(summary(fiveHour).props['aria-expanded']).toBe(true);
    expect(label(fiveHour)).toBe('Throttle at 76%');
    expect(thresholdInput(renderer, fiveHour).props.value).toBe('76');
    expect(renderer.root.findAllByProps({ 'data-usage-threshold-input': fable })).toHaveLength(0);

    expand(renderer, fable);
    expect(label(fable)).toBe('No throttle');

    expand(renderer, fiveHour);
    expect(label(fiveHour)).toBe('');
    expect(renderer.root.findAllByProps({ 'data-usage-threshold-input': fiveHour })).toHaveLength(0);
  });

  it('saves exact row targets, clears legacy fallback, and caches the policy the server stored', async () => {
    const stored = {
      enabled: false,
      threshold: 0.82,
      accounts: { subscription: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.83 }] } },
    };
    harness.storedPolicy = stored;
    const renderer = mount();
    const fiveHour = targetKey('anthropic', 'five_hour');
    const overage = targetKey('anthropic', 'seven_day_overage_included');
    expand(renderer, fiveHour);
    expand(renderer, overage);

    act(() => thresholdInput(renderer, fiveHour).props.onChange({ target: { value: '83' } }));
    await act(async () => { await saveButton(renderer, fiveHour).props.onClick(); });
    await act(async () => { await resetButton(renderer, overage).props.onClick(); });
    await act(async () => {
      await renderer.root.findByProps({ 'data-usage-legacy-clear': 'anthropic' }).props.onClick();
    });

    expect(harness.mutations).toContainEqual({
      kind: 'config.setProviderRateLimitPolicy',
      args: { provider: 'anthropic', windowType: 'five_hour', enabled: true, threshold: 0.83 },
    });
    expect(harness.mutations).toContainEqual({
      kind: 'config.setProviderRateLimitPolicy',
      args: { provider: 'anthropic', windowType: 'seven_day_overage_included', enabled: true },
    });
    expect(harness.mutations).toContainEqual({
      kind: 'config.setProviderRateLimitPolicy',
      args: { provider: 'anthropic', enabled: true },
    });
    expect(providerRateLimitsValue(currentConfig).anthropic).toEqual(stored);
  });

  it('saves an account row\'s policy for that account only', async () => {
    currentUsage = [...usage, { ...usage[0], route: 'work', label: 'Work', displayName: 'Anthropic (Work)', billing: 'subscription' }];
    const renderer = mount();
    const workFiveHour = targetKey('anthropic@work', 'five_hour');
    expect(renderer.root.findAllByProps({ 'data-usage-row': 'anthropic::subscription::work' }).length).toBeGreaterThan(0);
    expand(renderer, workFiveHour);
    await act(async () => { await toggle(renderer, workFiveHour).props.onClick(); });

    expect(harness.mutations).toContainEqual({
      kind: 'config.setProviderRateLimitPolicy',
      args: expect.objectContaining({ provider: 'anthropic', account: 'work', windowType: 'five_hour' }),
    });
  });

  it('tracks pending and errors per row without blocking sibling rows or refresh', async () => {
    const fiveHour = targetKey('anthropic', 'five_hour');
    const sevenDay = targetKey('anthropic', 'seven_day');
    const codexPrimary = targetKey('openai-codex', 'codex_primary');
    let resolveFiveHour!: () => void;
    harness.deferredPolicySaves[fiveHour] = new Promise<void>((resolve) => { resolveFiveHour = resolve; });
    const renderer = mount();
    for (const key of [fiveHour, sevenDay, codexPrimary]) expand(renderer, key);

    act(() => thresholdInput(renderer, fiveHour).props.onChange({ target: { value: '84' } }));
    await act(async () => {
      saveButton(renderer, fiveHour).props.onClick();
      await Promise.resolve();
    });

    expect(saveButton(renderer, fiveHour).props.disabled).toBe(true);
    expect(thresholdInput(renderer, sevenDay).props.disabled).toBe(false);
    act(() => renderer.root.findByProps({ 'data-usage-refresh': true }).props.onClick());
    expect(harness.mutations).toContainEqual({ kind: 'system.refreshUsage', args: {} });

    act(() => { resolveFiveHour(); });
    await act(async () => { await Promise.resolve(); });

    harness.policyErrorsByTarget[codexPrimary] = new Error('write failed');
    await act(async () => { await toggle(renderer, codexPrimary).props.onClick(); });
    expect(JSON.stringify(renderer.toJSON())).toContain('write failed');
  });

  it('re-collects once when the page opens, and not again on re-render', () => {
    const renderer = mount();
    expect(harness.mutations).toEqual([{ kind: 'system.refreshUsage', args: {} }]);
    act(() => renderer.update(<LangProvider><UsagePanel /></LangProvider>));
    expect(harness.mutations).toHaveLength(1);
  });

  it('invokes system.refreshUsage on every click and writes the returned snapshot', () => {
    const renderer = mount();
    const refresh = renderer.root.findByProps({ 'data-usage-refresh': true });

    act(() => refresh.props.onClick());
    act(() => refresh.props.onClick());

    // The first entry is the refresh on open.
    expect(harness.mutations).toEqual([
      { kind: 'system.refreshUsage', args: {} },
      { kind: 'system.refreshUsage', args: {} },
      { kind: 'system.refreshUsage', args: {} },
    ]);
    expect(harness.queryWrites).toContainEqual({ key: ['system.usageStatus', {}], value: usage });
  });

  it('keeps refresh unthrottled and clickable while a refresh is pending', () => {
    harness.refreshPending = true;
    const renderer = mount();
    const refresh = renderer.root.findByProps({ 'data-usage-refresh': true });

    expect(refresh.props.disabled).toBeFalsy();
    act(() => refresh.props.onClick());
    act(() => refresh.props.onClick());
    expect(harness.mutations).toHaveLength(3);
  });
});

describe('desktop Settings Usage panel banked resets', () => {
  const withResets: SystemUsageStatus = usage.map((record) => {
    if (record.provider === 'openai-codex') {
      return { ...record, resetCredits: { availableCount: 1, credits: [{ id: 'credit-1', title: 'Full reset', expiresAt: NOW + 3 * 86400 }] } };
    }
    if (record.provider === 'anthropic') {
      return { ...record, resetCredits: { availableCount: 2, atLimit: true, credits: [
        { id: 'grant_1', title: 'Reset', expiresAt: NOW + 5 * 86400, clears: ['five_hour', 'seven_day'], count: 2 },
      ] } };
    }
    return record;
  });
  const resetBlock = (renderer: ReturnType<typeof mount>, provider: string) => (
    renderer.root.findByProps({ 'data-usage-resets': provider })
  );

  it('spends a reset only after the confirm step and writes back the returned usage', () => {
    currentUsage = withResets;
    const after = withResets.map((record) => (record.provider === 'openai-codex'
      ? { ...record, resetCredits: { availableCount: 0, credits: [] } }
      : record));
    harness.redeemResult = { provider: 'openai-codex', status: 'reset', cleared: [], usage: after };
    const renderer = mount();
    const codex = resetBlock(renderer, 'openai-codex');
    act(() => codex.findByProps({ 'data-usage-reset-use': true }).props.onClick());
    expect(harness.mutations.filter((entry) => entry.kind === 'system.redeemUsageReset')).toHaveLength(0);
    act(() => codex.findByProps({ 'data-usage-reset-confirm-action': true }).props.onClick());

    expect(harness.mutations.filter((entry) => entry.kind === 'system.redeemUsageReset')).toEqual([
      { kind: 'system.redeemUsageReset', args: { provider: 'openai-codex' } },
    ]);
    expect(harness.queryWrites.at(-1)).toEqual({ key: ['system.usageStatus', {}], value: after });
    act(() => renderer.unmount());
  });

  it('spends a reset on the named account whose row it sits on', () => {
    const claude = withResets.find((record) => record.provider === 'anthropic')!;
    currentUsage = [...withResets, {
      ...claude, billing: 'subscription', route: 'school', label: 'School', displayName: 'Anthropic (School)',
    }];
    const renderer = mount();
    const school = resetBlock(renderer, 'anthropic:school');
    act(() => school.findByProps({ 'data-usage-reset-use': true }).props.onClick());
    act(() => resetBlock(renderer, 'anthropic:school').findByProps({ 'data-usage-reset-confirm-action': true }).props.onClick());

    expect(harness.mutations.filter((entry) => entry.kind === 'system.redeemUsageReset')).toEqual([
      { kind: 'system.redeemUsageReset', args: { provider: 'anthropic', connection: 'school' } },
    ]);
    act(() => renderer.unmount());
  });

  it('confirms a Claude reset with its account-wide scope and spends it on the Claude account', () => {
    currentUsage = withResets;
    const renderer = mount();
    const claude = resetBlock(renderer, 'anthropic');
    expect(claude.findAllByProps({ 'data-usage-reset-confirm': true })).toHaveLength(0);
    act(() => claude.findByProps({ 'data-usage-reset-use': true }).props.onClick());

    expect(resetBlock(renderer, 'openai-codex').findAllByProps({ 'data-usage-reset-confirm': true })).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).toContain('Clears the 5 hours, 7 days limits for the whole account, claude.ai and every other device included.');
    act(() => resetBlock(renderer, 'anthropic').findByProps({ 'data-usage-reset-confirm-action': true }).props.onClick());

    expect(harness.mutations.filter((entry) => entry.kind === 'system.redeemUsageReset')).toEqual([
      { kind: 'system.redeemUsageReset', args: { provider: 'anthropic' } },
    ]);
    act(() => renderer.unmount());
  });

  it('offers each kind of Claude reset on its own line and spends the chosen kind\'s credit', () => {
    currentUsage = withResets.map((record) => (record.provider === 'anthropic'
      ? { ...record, resetCredits: { availableCount: 2, atLimit: true, credits: [
        { id: 'full', title: null, expiresAt: NOW + 86400, clears: ['five_hour', 'seven_day', 'seven_day_overage_included'] },
        { id: 'fable', title: null, expiresAt: NOW + 2 * 86400, clears: ['five_hour', 'seven_day_overage_included'] },
      ] } }
      : record));
    const renderer = mount();
    const claude = resetBlock(renderer, 'anthropic');
    const useButtons = claude.findAll((node) => node.props['data-usage-reset-use'] === true, { deep: false });
    expect(useButtons).toHaveLength(2);
    const full = claude.findByProps({ 'data-usage-reset-kind': 'five_hour,seven_day,seven_day_overage_included' });
    act(() => full.findByProps({ 'data-usage-reset-use': true }).props.onClick());
    expect(resetBlock(renderer, 'anthropic').findAllByProps({ 'data-usage-reset-use': true })).toHaveLength(0);
    act(() => resetBlock(renderer, 'anthropic').findByProps({ 'data-usage-reset-confirm-action': true }).props.onClick());

    expect(harness.mutations.filter((entry) => entry.kind === 'system.redeemUsageReset')).toEqual([
      { kind: 'system.redeemUsageReset', args: { provider: 'anthropic', creditId: 'full' } },
    ]);
    act(() => renderer.unmount());
  });

  it('shows the count and earliest expiry per card, and the last outcome only on the card it was for', () => {
    currentUsage = withResets;
    harness.redeemResult = { provider: 'anthropic', status: 'nothing_to_reset', cleared: [], usage: withResets };
    const renderer = mount();

    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain('Banked resets 1');
    expect(text).toContain(`next expires ${clockOrDate((NOW + 3 * 86400) * 1000, NOW * 1000, 'en')}`);
    expect(text).toContain('Full reset 2');
    expect(resetBlock(renderer, 'anthropic').findByProps({ 'data-usage-reset-outcome': 'nothing_to_reset' })).toBeTruthy();
    expect(resetBlock(renderer, 'openai-codex').findAllByProps({ 'data-usage-reset-outcome': 'nothing_to_reset' })).toHaveLength(0);
    act(() => renderer.unmount());
  });
});
