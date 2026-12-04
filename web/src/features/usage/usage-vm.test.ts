import { describe, expect, it } from 'vitest';
import type { ProviderRateLimits, SystemUsageStatus } from '@cortex-agent/ui-contract';
import { clockOrDate } from '@/i18n/time-format';
import { buildUsageView, resetOutcomeView, utilizationSeverity } from './usage-vm';

const NOW = 1_800_000_000;

const status: SystemUsageStatus = [
  {
    provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'live',
    observedAt: NOW - 30,
    windows: [
      { type: 'five_hour', utilization: 0.54, resetsAt: NOW + 2 * 3600 },
      { type: 'seven_day', utilization: 0.31, resetsAt: NOW + 3 * 86400 },
      { type: 'seven_day_overage_included', utilization: 0.76, resetsAt: NOW + 4 * 86400 },
      { type: 'model_scoped', label: 'Fable', utilization: 0.1, resetsAt: null },
      { type: 'model_scoped', label: 'Lyric', utilization: 0.2, resetsAt: null },
      { type: 'model_scoped', utilization: 0.3, resetsAt: null },
      { type: 'nimbus_quill', utilization: null, resetsAt: null },
    ],
  },
  {
    provider: 'openai-codex', displayName: 'OpenAI Codex', modes: ['openai-codex'], freshness: 'stale',
    observedAt: NOW - 30 * 60,
    windows: [
      { type: 'codex_primary', utilization: 0.72, resetsAt: NOW + 45 * 60 },
      { type: 'codex_secondary', utilization: 0.19, resetsAt: NOW + 6 * 86400 },
    ],
  },
  {
    provider: 'deepseek', displayName: 'DeepSeek', modes: ['deepseek'], freshness: 'unsupported',
    observedAt: NOW - 120, windows: [], spend: { today: 1.234, month: 12.5 },
  },
  {
    provider: 'openrouter', displayName: 'OpenRouter', modes: ['openrouter'], freshness: 'never',
    observedAt: null, windows: [], note: 'push-only: waiting for next call',
  },
];

const policies: ProviderRateLimits = {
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
};

describe('buildUsageView', () => {
  it('resolves each account\'s policy from its own entry, else the provider-wide one', () => {
    const rows: SystemUsageStatus = [
      { ...status[0], billing: 'subscription', windows: [{ type: 'five_hour', utilization: 0.5, resetsAt: NOW + 60 }] },
      { ...status[0], billing: 'subscription', route: 'work', label: 'Work', windows: [{ type: 'five_hour', utilization: 0.5, resetsAt: NOW + 60 }] },
    ];
    const limits: ProviderRateLimits = {
      anthropic: {
        windows: [{ type: 'five_hour', enabled: true, threshold: 0.7 }],
        accounts: { work: { windows: [{ type: 'five_hour', enabled: false }] } },
      },
    };
    const [own, work] = buildUsageView(rows, limits, NOW, 'en').providers.map(provider => provider.windows[0].policy);
    expect(own).toMatchObject({ target: { provider: 'anthropic', account: null }, enabled: true, thresholdPercent: 70 });
    expect(work).toMatchObject({ target: { provider: 'anthropic', account: 'work' }, enabled: false });
  });

  it('attaches per-window policy views, exact defaults, and a legacy fallback notice, dropping unknown and unlabeled buckets', () => {
    const vm = buildUsageView(status, policies, NOW, 'en');
    const anthropic = vm.providers[0] as any;
    const codex = vm.providers[1] as any;

    expect(vm.providers.map(provider => provider.provider)).toEqual([
      'anthropic', 'openai-codex', 'deepseek', 'openrouter',
    ]);
    expect(anthropic.legacyFallback).toEqual({
      target: { provider: 'anthropic', account: null, windowType: null, windowLabel: null },
      enabled: false,
      thresholdPercent: 82,
    });
    expect(anthropic.windows.map((window: any) => ({
      type: window.type,
      label: window.label,
      threshold: window.policy?.thresholdPercent ?? null,
      defaultThreshold: window.policy?.defaultThresholdPercent ?? null,
      enabled: window.policy?.enabled ?? null,
      fallback: window.policy?.usesLegacyFallback ?? null,
    }))).toEqual([
      { type: 'five_hour', label: '5 hours', threshold: 76, defaultThreshold: 90, enabled: true, fallback: false },
      { type: 'seven_day', label: '7 days', threshold: 95, defaultThreshold: 95, enabled: true, fallback: false },
      { type: 'seven_day_overage_included', label: '7 days (incl. overage)', threshold: 82, defaultThreshold: 95, enabled: false, fallback: true },
      { type: 'model_scoped', label: 'Fable', threshold: 90, defaultThreshold: 90, enabled: false, fallback: false },
      { type: 'model_scoped', label: 'Lyric', threshold: 82, defaultThreshold: 90, enabled: false, fallback: true },
    ]);
    expect(codex.legacyFallback).toBeNull();
    expect(codex.windows.map((window: any) => window.policy?.thresholdPercent)).toEqual([91, 90]);
  });

  it('offers a stop threshold on five-hour windows only: Anthropic five_hour and Codex primary', () => {
    const limits: ProviderRateLimits = {
      'openai-codex': { windows: [{ type: 'codex_primary', enabled: true, threshold: 0.9, stopThreshold: 0.96 }] },
    };
    const vm = buildUsageView(status, limits, NOW, 'en');
    const stops = (index: number) => vm.providers[index].windows.map((window: any) => [window.type, window.policy?.stoppable, window.policy?.stopPercent]);
    expect(stops(0).slice(0, 2)).toEqual([['five_hour', true, null], ['seven_day', false, null]]);
    expect(stops(1)).toEqual([['codex_primary', true, 96], ['codex_secondary', false, null]]);
  });

  it('names the model on a labelled overage-included window and keys its policy by type alone', () => {
    const windows = [{ type: 'seven_day_overage_included', label: 'Fable', utilization: 0.16, resetsAt: NOW + 3600 }];
    const record = { ...status[0], windows };
    const limits: ProviderRateLimits = {
      anthropic: { windows: [{ type: 'seven_day_overage_included', enabled: true, threshold: 0.8 }] },
    };
    const window = buildUsageView([record], limits, NOW, 'zh').providers[0].windows[0] as any;

    expect(window.label).toBe('7 天（Fable）');
    expect(window.policy).toMatchObject({
      target: { provider: 'anthropic', account: null, windowType: 'seven_day_overage_included', windowLabel: null },
      thresholdPercent: 80,
    });
  });

  it('marks elapsed reset timestamps instead of describing them as future', () => {
    const vm = buildUsageView([{
      provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'stale',
      observedAt: NOW - 3600, windows: [
        { type: 'five_hour', utilization: 0.54, resetsAt: NOW - 60 },
      ],
    }], policies, NOW, 'en');

    expect(vm.providers[0].windows[0]).toMatchObject({
      resetsAt: NOW - 60, resetAtLabel: null, resetElapsed: true,
    });
  });

  it('labels a reset with the local clock, dated only when it is not today', () => {
    const sec = (date: Date) => date.getTime() / 1000;
    const now = sec(new Date(2026, 10, 27, 9, 0));
    const record = (resetsAt: number): SystemUsageStatus => [{
      provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'live',
      observedAt: now, windows: [{ type: 'five_hour', utilization: 0.5, resetsAt }],
    }];
    const label = (resetsAt: number, lang: 'en' | 'zh') => buildUsageView(record(resetsAt), null, now, lang).providers[0].windows[0].resetAtLabel;

    expect(label(sec(new Date(2026, 10, 27, 14, 30)), 'en')).toBe('14:30');
    expect(label(sec(new Date(2026, 10, 30, 2, 5)), 'en')).toBe('Nov 30 02:05');
    expect(label(sec(new Date(2026, 10, 30, 2, 5)), 'zh')).toBe('11月30日 02:05');
  });

  it('keeps windows configurable only while config is ready', () => {
    const vm = buildUsageView(status.slice(0, 2), null, NOW, 'en');

    expect((vm.providers[0].windows[0] as any).policy).toBeNull();
    expect((vm.providers[0] as any).legacyFallback).toBeNull();
    expect((vm.providers[1].windows[0] as any).policy).toBeNull();
  });

  it('classifies utilization severity at the 70% and 90% thresholds', () => {
    expect(utilizationSeverity(null)).toBe('normal');
    expect(utilizationSeverity(0)).toBe('normal');
    expect(utilizationSeverity(0.699)).toBe('normal');
    expect(utilizationSeverity(0.7)).toBe('warning');
    expect(utilizationSeverity(0.899)).toBe('warning');
    expect(utilizationSeverity(0.9)).toBe('danger');
    expect(utilizationSeverity(1)).toBe('danger');
  });

  it('grades window severity and separates failure notes from informational ones', () => {
    const vm = buildUsageView([
      {
        provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'live',
        observedAt: NOW,
        windows: [
          { type: 'five_hour', utilization: 0.54, resetsAt: null },
          { type: 'seven_day', utilization: 0.7, resetsAt: null },
          { type: 'model_scoped', label: 'Fable', utilization: 0.93, resetsAt: null },
          { type: 'nimbus_quill', utilization: null, resetsAt: null },
        ],
        note: 'Anthropic usage collection failed: HTTP 429',
      },
      {
        provider: 'openrouter', displayName: 'OpenRouter', modes: ['openrouter'], freshness: 'never',
        observedAt: null, windows: [], note: 'push-only: waiting for next call',
      },
    ], policies, NOW, 'en');

    expect(vm.providers[0].windows.map(window => window.severity)).toEqual([
      'normal', 'warning', 'danger',
    ]);
    expect(vm.providers[0].noteTone).toBe('error');
    expect(vm.providers[1].noteTone).toBe('info');
  });

  it('keeps a legacy fallback clearable before a never-observed provider has quota rows', () => {
    const openrouter = status.find((provider) => provider.provider === 'openrouter')!;
    const vm = buildUsageView([openrouter], {
      openrouter: { enabled: false, threshold: 0.8 },
    }, NOW, 'en');

    expect(vm.providers[0].windows).toEqual([]);
    expect(vm.providers[0].legacyFallback).toEqual({
      target: { provider: 'openrouter', account: null, windowType: null, windowLabel: null },
      enabled: false,
      thresholdPercent: 80,
    });
  });

  it('leaves the 90-day total empty on a row stored without one', () => {
    const vm = buildUsageView([
      {
        provider: 'deepseek', displayName: 'DeepSeek', modes: ['deepseek'], freshness: 'unsupported',
        billing: 'api', observedAt: null, windows: [], spend: { today: 1, month: 4 },
      },
    ], null, NOW, 'en');

    expect(vm.providers[0].spend).toEqual({ today: '$1.00', month: '$4.00', all: null });
  });

  it('gives a provider billed both ways two rows with distinct keys', () => {
    const vm = buildUsageView([
      {
        provider: 'anthropic', displayName: 'Anthropic', modes: ['api'], freshness: 'unsupported',
        billing: 'api', observedAt: null, windows: [], spend: { today: 2.25, month: 8.5, all: 40 },
      },
      {
        provider: 'anthropic', displayName: 'Anthropic', modes: ['plan'], freshness: 'stale',
        billing: 'subscription', observedAt: NOW - 60,
        windows: [{ type: 'five_hour', utilization: 0.4, resetsAt: NOW + 3600 }],
      },
    ], null, NOW, 'en');

    expect(vm.providers.map((provider) => provider.key)).toEqual([
      'anthropic::subscription', 'anthropic::api',
    ]);
    expect(vm.providers[0].spend).toBeNull();
    expect(vm.providers[0].windows).toHaveLength(1);
    expect(vm.providers[1].spend).toEqual({ today: '$2.25', month: '$8.50', all: '$40.00' });
    expect(vm.providers[1].windows).toEqual([]);
  });

  it('ranks unpinned providers by quota, then billing, then monthly spend', () => {
    const row = (
      provider: string,
      extra: Partial<SystemUsageStatus[number]>,
    ): SystemUsageStatus[number] => ({
      provider, displayName: provider, modes: [], freshness: 'unsupported',
      observedAt: null, windows: [], ...extra,
    });
    const vm = buildUsageView([
      row('cheap', { billing: 'api', spend: { today: 0, month: 1 } }),
      row('pricey', { billing: 'api', spend: { today: 0, month: 90 } }),
      row('covered', { billing: 'subscription', freshness: 'never' }),
      row('metered-with-quota', {
        billing: 'api', freshness: 'stale', observedAt: NOW - 5,
        windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }],
      }),
    ], null, NOW, 'en');

    expect(vm.providers.map((provider) => provider.provider)).toEqual([
      'metered-with-quota', 'covered', 'pricey', 'cheap',
    ]);
  });

  it('hides a row with nothing to show but keeps rows with spend, a pending quota or a note', () => {
    const row = (
      provider: string,
      extra: Partial<SystemUsageStatus[number]>,
    ): SystemUsageStatus[number] => ({
      provider, displayName: provider, modes: [], freshness: 'unsupported',
      observedAt: null, windows: [], ...extra,
    });
    const vm = buildUsageView([
      row('empty-subscription', { billing: 'subscription' }),
      row('metered', { billing: 'api', spend: { today: 0, month: 1 } }),
      row('pending', { billing: 'subscription', freshness: 'never' }),
      row('noted', { billing: 'subscription', note: 'quota read failed' }),
    ], null, NOW, 'en');

    expect(vm.providers.map((provider) => provider.provider).sort()).toEqual(['metered', 'noted', 'pending']);
  });

  it('passes an unknown provider through without inventing or dropping it', () => {
    const vm = buildUsageView([{
      provider: 'moonshot-ai', displayName: 'Moonshot Ai', modes: ['moonshot-ai'],
      freshness: 'unsupported', billing: 'api', observedAt: null, windows: [],
      spend: { today: 0.5, month: 3.25 },
    }], null, NOW, 'en');

    expect(vm.providers).toHaveLength(1);
    expect(vm.providers[0]).toMatchObject({
      key: 'moonshot-ai::api',
      provider: 'moonshot-ai',
      billing: 'api',
      displayName: 'Moonshot Ai',
    });
  });
});

describe('banked resets', () => {
  const claude = status[0];
  const codex = status[1];
  const CODEX_CONFIRM = ['Restores Codex usage for this account on every device. This cannot be undone.'];

  it('shows the spendable count and the earliest live expiry, dropping credits that lapsed', () => {
    const vm = buildUsageView([{
      ...codex,
      resetCredits: {
        availableCount: 3,
        credits: [
          { id: 'lapsed', title: 'Full reset', expiresAt: NOW - 60 },
          { id: 'next', title: 'Full reset', expiresAt: NOW + 29 * 86400 + 3 * 3600 },
          { id: 'later', title: null, expiresAt: null },
        ],
      },
    }], null, NOW, 'en');

    expect(vm.providers[0].resets).toEqual({
      provider: 'openai-codex', connection: null,
      kinds: [{
        key: '', summary: 'Banked resets 2', available: 2, creditId: null,
        nextExpiresAt: NOW + 29 * 86400 + 3 * 3600,
        nextExpiresAtLabel: clockOrDate((NOW + 29 * 86400 + 3 * 3600) * 1000, NOW * 1000, 'en'), confirm: CODEX_CONFIRM,
      }],
      cooldownUntilLabel: null,
    });
  });

  it('falls back to the reported count when the credit list is unknown, and is absent without reset info', () => {
    const counted = buildUsageView([{ ...codex, resetCredits: { availableCount: 1, credits: [] } }], null, NOW, 'en');
    expect(counted.providers[0].resets).toEqual({
      provider: 'openai-codex', connection: null,
      kinds: [{
        key: '', summary: 'Banked resets 1', available: 1, creditId: null,
        nextExpiresAt: null, nextExpiresAtLabel: null, confirm: CODEX_CONFIRM,
      }],
      cooldownUntilLabel: null,
    });
    expect(buildUsageView([codex], null, NOW, 'en').providers[0].resets).toBeNull();
  });

  it('keeps resets held back by a cooldown and names when it ends, until it has passed', () => {
    const cooling = {
      ...claude,
      resetCredits: {
        availableCount: 2,
        cooldownUntil: NOW + 600,
        credits: [{ id: 'fable', title: null, expiresAt: NOW + 90 * 86400, clears: ['five_hour'], count: 2 }],
      },
    };
    const resets = buildUsageView([cooling], null, NOW, 'en').providers[0].resets;
    expect(resets?.kinds.map((kind) => kind.available)).toEqual([2]);
    expect(resets?.cooldownUntilLabel).toBe(clockOrDate((NOW + 600) * 1000, NOW * 1000, 'en'));
    expect(buildUsageView([cooling], null, NOW + 601, 'en').providers[0].resets?.cooldownUntilLabel).toBeNull();
  });

  const FULL = ['five_hour', 'seven_day', 'seven_day_overage_included'];
  const FABLE = ['five_hour', 'seven_day_overage_included'];
  const claudeWindows = [
    { type: 'five_hour', utilization: 0.54, resetsAt: NOW + 2 * 3600 },
    { type: 'seven_day', utilization: 0.31, resetsAt: NOW + 3 * 86400 },
    { type: 'seven_day_overage_included', label: 'Fable', utilization: 0.76, resetsAt: NOW + 4 * 86400 },
  ];

  it('splits Claude resets by the windows they clear, each kind naming the credit it spends', () => {
    const vm = buildUsageView([{
      ...claude,
      windows: claudeWindows,
      resetCredits: {
        availableCount: 4,
        atLimit: false,
        nextCreditId: 'full',
        credits: [
          { id: 'full', title: 'Full', expiresAt: NOW + 29 * 86400, clears: FULL, count: 1 },
          { id: 'fable-6mo', title: 'Fable', expiresAt: NOW + 117 * 86400, clears: [...FABLE].reverse(), count: 1 },
          { id: 'fable', title: 'Fable', expiresAt: NOW + 100 * 86400, clears: FABLE, count: 2 },
        ],
      },
    }], null, NOW, 'en');

    const kinds = vm.providers[0].resets?.kinds ?? [];
    const at = (days: number) => clockOrDate((NOW + days * 86400) * 1000, NOW * 1000, 'en');
    expect(kinds.map((kind) => [kind.summary, kind.available, kind.creditId, kind.nextExpiresAtLabel])).toEqual([
      ['Full reset 1', 1, 'full', at(29)],
      ['Fable reset 3', 3, 'fable', at(100)],
    ]);
    expect(kinds[0].confirm[0]).toContain('Clears the 5 hours, 7 days, 7 days (Fable) limits');
    expect(kinds[1].confirm).toEqual([
      'Clears the 5 hours, 7 days (Fable) limits for the whole account, claude.ai and every other device included. This cannot be undone.',
      'Not at a limit right now: 5 hours 54% · 7 days (Fable) 76%.',
    ]);
  });

  it('leaves the pick to the server while the account holds one kind only', () => {
    const vm = buildUsageView([{
      ...claude,
      windows: claudeWindows,
      resetCredits: { availableCount: 1, atLimit: true, credits: [{ id: 'full', title: null, expiresAt: null, clears: FULL }] },
    }], null, NOW, 'zh');

    expect(vm.providers[0].resets?.kinds).toMatchObject([{ summary: '完整重置 1', creditId: null }]);
  });

  it('says nothing about current use while the Claude account is at a limit', () => {
    const vm = buildUsageView([{
      ...claude,
      resetCredits: { availableCount: 1, atLimit: true, credits: [{ id: 'g', title: null, expiresAt: null }] },
    }], null, NOW, 'zh');

    expect(vm.providers[0].resets?.kinds[0].confirm).toEqual([
      '将清空整个账号的 用量 限额，claude.ai 与其他所有设备一并生效，且无法撤销。',
    ]);
  });

  it('keeps a row per account and spends a reset on the row\'s own account', () => {
    const own = { ...claude, billing: 'subscription' as const };
    const school = {
      ...own, route: 'school', label: 'School', displayName: 'Anthropic (School)',
      resetCredits: { availableCount: 1, credits: [] },
    };
    const vm = buildUsageView([school, own], null, NOW, 'en');
    expect(vm.providers.map((row) => [row.key, row.displayName])).toEqual([
      ['anthropic::subscription', 'Anthropic'],
      ['anthropic::subscription::school', 'Anthropic (School)'],
    ]);
    expect(vm.providers[1].resets).toMatchObject({ provider: 'anthropic', connection: 'school' });
  });

  it('keeps a row per PI account: a Codex account spends its own resets, a metered account shows its spend', () => {
    const lab = {
      ...codex, billing: 'subscription' as const, route: 'codex-lab', label: 'Lab', displayName: 'OpenAI Codex (Lab)',
      resetCredits: { availableCount: 1, credits: [] },
    };
    const work = { ...status[2], billing: 'api' as const, route: 'ds-work', label: 'Work', displayName: 'DeepSeek (Work)' };
    const vm = buildUsageView([lab, { ...codex, billing: 'subscription' as const }, work, status[2]], null, NOW, 'en');
    const rows = Object.fromEntries(vm.providers.map((row) => [row.displayName, row]));
    expect(Object.keys(rows).sort()).toEqual(['DeepSeek', 'DeepSeek (Work)', 'OpenAI Codex', 'OpenAI Codex (Lab)']);
    expect(rows['OpenAI Codex (Lab)'].resets).toMatchObject({ provider: 'openai-codex', connection: 'codex-lab', kinds: [{ available: 1 }] });
    expect(rows['OpenAI Codex'].resets).toBeNull();
    expect(rows['DeepSeek (Work)'].key).not.toBe(rows.DeepSeek.key);
  });

  it('offers no reset to spend on a metered row', () => {
    const vm = buildUsageView([{ ...claude, billing: 'api', resetCredits: { availableCount: 1, credits: [] } }], null, NOW, 'en');
    expect(vm.providers[0].resets?.provider).toBeNull();
  });

  it('labels every redeem outcome', () => {
    expect(resetOutcomeView('reset')).toEqual({ label: 'usageResetDone', tone: 'success' });
    expect(resetOutcomeView('nothing_to_reset')).toEqual({ label: 'usageResetNothing', tone: 'info' });
    expect(resetOutcomeView('cooldown').label).toBe('usageResetCooldown');
    expect(resetOutcomeView('ineligible').label).toBe('usageResetIneligible');
    expect(resetOutcomeView('signed_out').label).toBe('usageResetSignedOut');
  });
});
