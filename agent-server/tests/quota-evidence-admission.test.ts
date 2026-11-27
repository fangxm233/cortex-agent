import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { preflightFailover } from '../src/domain/runs/account-failover.js';
import { CONFIG_DIR } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import type { EngineSelection } from '../src/domain/agents/engine-selection.js';
import type { ProviderUsage } from '../src/domain/costs/usage-store.js';
import type { QuotaWindowEvidence } from '../src/domain/costs/quota-window-evidence.js';
import { disposeQuotaAdmission, flushQuotaAdmission, initQuotaAdmission, observeQuotaUsage, quotaPauseFor } from '../src/domain/costs/quota-admission.js';

const NOW = 1_800_000_000_000;
const selection: EngineSelection = { backend: 'claude', provider: null, connection: 'work', model: 'claude-sonnet-4-5', thinking: null };
let evidence: QuotaWindowEvidence[];
let fail: boolean;
const pause = (purpose: 'automatic' | 'human' | 'cache-refresh' = 'automatic', ref = selection) => quotaPauseFor(ref, purpose);
function row(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return { provider: 'anthropic', route: 'work', billing: 'subscription', displayName: 'Claude', modes: ['work'],
    observedAt: NOW / 1000, freshness: 'live', windows: [{ type: 'five_hour', utilization: 0.89, resetsAt: NOW / 1000 + 300 }], ...overrides };
}
async function boot(records: ProviderUsage[] = []) {
  const persistence = { load: async () => [], save: async () => {}, loadEvidence: async () => evidence,
    saveEvidence: async (next: QuotaWindowEvidence[]) => { if (fail) throw new Error('disk unavailable'); evidence = structuredClone(next); } };
  await initQuotaAdmission({ persistence, loadUsage: async () => records });
}
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(NOW); evidence = []; fail = false;
  await updateSettings({ providerRateLimits: { anthropic: { enabled: true, threshold: 0.8 } } });
  await boot([row()]);
});
afterEach(async () => {
  await flushQuotaAdmission(); disposeQuotaAdmission(); resetSettingsForTests();
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true }); vi.useRealTimers();
});

test.each(['stale', 'never', 'unsupported'] as const)('%s cannot release a live over-threshold window', async (freshness) => {
  observeQuotaUsage([row({ freshness, observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await flushQuotaAdmission();
  expect(pause()?.kind).toBe('soft'); expect(pause('human')).toBeNull();
});
test('the identical stale copy cannot release a window without advancing time or reset', async () => {
  observeQuotaUsage([row({ freshness: 'stale' })]); await flushQuotaAdmission();
  expect(pause()?.kind).toBe('soft');
});
test('empty or incomplete live readings preserve a missing weekly window and its original timestamp', async () => {
  observeQuotaUsage([row({ windows: [{ type: 'seven_day', utilization: 0.98, resetsAt: NOW / 1000 + 600 }] })]);
  await flushQuotaAdmission();
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [] })]);
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 2, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await flushQuotaAdmission();
  expect(pause()?.windows.map(w => w.type)).toEqual(['seven_day']);
  expect(pause('cache-refresh')?.kind).toBe('soft');
  expect(evidence.find(w => w.type === 'seven_day')?.observedAt).toBe(NOW);
});
test('only a newer live matching reading releases the soft pause', async () => {
  const low = [{ type: 'five_hour', utilization: 0.1, resetsAt: NOW / 1000 + 300 }];
  for (const observedAt of [NOW / 1000 - 1, NOW / 1000]) {
    observeQuotaUsage([row({ observedAt, windows: low })]); await flushQuotaAdmission(); expect(pause()?.kind).toBe('soft');
  }
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: low })]); await flushQuotaAdmission(); expect(pause()).toBeNull();
});
test.each([null, -1, NaN])('invalid live utilization %s does not erase evidence', async utilization => {
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization, resetsAt: null }] })]);
  await flushQuotaAdmission(); expect(pause()?.kind).toBe('soft');
});
test('a newer stale low value cannot erase a saved pause across restart', async () => {
  disposeQuotaAdmission();
  await boot([row({ freshness: 'stale', observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  expect(pause()?.kind).toBe('soft');
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 2, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await flushQuotaAdmission(); disposeQuotaAdmission(); await boot([]); expect(pause()).toBeNull();
});
test('legacy stale over-threshold snapshots seed conservative evidence but not live freshness', async () => {
  evidence = []; disposeQuotaAdmission(); await boot([row({ freshness: 'stale' })]);
  expect(pause()?.kind).toBe('soft'); expect(evidence[0]?.source).toBe('legacy-stale');
  await vi.advanceTimersByTimeAsync(300_000); expect(pause()).toBeNull();
});
test('a failed recovery write retains the pause and cannot announce recovery before persistence', async () => {
  fail = true;
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await flushQuotaAdmission(); expect(pause()?.kind).toBe('soft');
  fail = false; await vi.advanceTimersByTimeAsync(5_000); expect(pause()).toBeNull();
});
test('soft recovery remains invisible until its evidence write completes', async () => {
  let finish!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }); let delay = false;
  const persistence = { load: async () => [], save: async () => {}, loadEvidence: async () => evidence,
    saveEvidence: async (next: QuotaWindowEvidence[]) => { if (delay) { entered(); await new Promise<void>(r => { finish = r; }); } evidence = structuredClone(next); } };
  await initQuotaAdmission({ persistence, loadUsage: async () => [] }); delay = true;
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  expect(await Promise.race([started.then(() => true), flushQuotaAdmission().then(() => false)])).toBe(true);
  expect(pause()?.kind).toBe('soft'); finish(); await flushQuotaAdmission(); expect(pause()).toBeNull();
});
test('known five-hour reset does not release weekly evidence after a stale update', async () => {
  observeQuotaUsage([row({ windows: [{ type: 'seven_day', utilization: 0.98, resetsAt: NOW / 1000 + 600 }] })]);
  observeQuotaUsage([row({ freshness: 'stale', windows: [] })]); await flushQuotaAdmission();
  await vi.advanceTimersByTimeAsync(300_000); expect(pause()?.windows.map(w => w.type)).toEqual(['seven_day']);
  await vi.advanceTimersByTimeAsync(300_000); expect(pause()).toBeNull();
});
test('account/model identities and runtime soft-policy changes remain independent', async () => {
  observeQuotaUsage([row({ route: 'other', windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  expect(pause()?.kind).toBe('soft'); expect(pause('automatic', { ...selection, connection: 'other' })).toBeNull();
  await updateSettings({ providerRateLimits: { anthropic: { enabled: true, threshold: 0.95 } } }); expect(pause()).toBeNull();
  await updateSettings({ providerRateLimits: { anthropic: { enabled: true, threshold: 0.8 } } }); expect(pause()?.kind).toBe('soft');
});


test('failed blocking writes remain safe immediately and bootstrap conservatively after restart', async () => {
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: NOW / 1000 + 300 }] })]);
  await flushQuotaAdmission(); expect(pause()).toBeNull(); fail = true;
  const high = row({ observedAt: NOW / 1000 + 2 });
  observeQuotaUsage([high]); expect(pause()?.kind).toBe('soft'); await flushQuotaAdmission();
  expect(pause()?.kind).toBe('soft');
  disposeQuotaAdmission(); fail = false; await boot([{ ...high, freshness: 'stale' }]);
  expect(pause()?.kind).toBe('soft');
});
test('a new-period pending blocker is immediate even if the previous period had higher utilization', async () => {
  await vi.advanceTimersByTimeAsync(300_000); expect(pause()).toBeNull(); fail = true;
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 301, windows: [{ type: 'five_hour', utilization: 0.81, resetsAt: NOW / 1000 + 600 }] })]);
  expect(pause()?.kind).toBe('soft'); await flushQuotaAdmission(); expect(pause()?.kind).toBe('soft');
});
test('failover cannot select a stale over-threshold account, but can select a truly recovered account', async () => {
  const limited = { ...selection, connection: 'school' };
  const deps = { enabled: () => true, logins: () => ['work', 'school'], billingOf: () => 'subscription',
    isRateLimited: (ref: EngineSelection) => ref.connection === 'school', quotaPurpose: 'automatic' as const };
  observeQuotaUsage([row({ freshness: 'stale' })]); await flushQuotaAdmission();
  expect(preflightFailover(limited, deps)).toBeNull();
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await flushQuotaAdmission(); expect(preflightFailover(limited, deps)?.to).toBe('work');
});
test('model-scoped weekly evidence survives missing and stale model windows without affecting other models', async () => {
  observeQuotaUsage([row({ windows: [{ type: 'model_scoped', label: 'Sonnet', utilization: 0.98, resetsAt: null }] })]);
  await flushQuotaAdmission(); await vi.advanceTimersByTimeAsync(300_000);
  observeQuotaUsage([row({ freshness: 'stale', windows: [] })]); await flushQuotaAdmission();
  expect(pause('cache-refresh')?.kind).toBe('soft');
  expect(pause('automatic', { ...selection, model: 'claude-opus-4-5' })).toBeNull();
});

test('a new generation hydrates only after an older evidence write completes', async () => {
  let finish!: () => void; let entered!: () => void; let delay = true;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const persistence = { load: async () => [], save: async () => {}, loadEvidence: async () => evidence,
    saveEvidence: async (next: QuotaWindowEvidence[]) => { if (delay) { entered(); await new Promise<void>(r => { finish = r; }); } evidence = structuredClone(next); } };
  await initQuotaAdmission({ persistence, loadUsage: async () => [] });
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 1, windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] })]);
  await started;
  const reboot = initQuotaAdmission({ persistence, loadUsage: async () => [] });
  delay = false; finish(); await reboot; expect(pause()).toBeNull();
  observeQuotaUsage([row({ observedAt: NOW / 1000 + 2 })]);
  expect(pause()?.kind).toBe('soft'); await flushQuotaAdmission();
  expect(evidence[0].observedAt).toBe(NOW + 2_000);
});
test.each(['never', 'unsupported'] as const)('legacy %s with no evidence cannot invent an exhausted account', async freshness => {
  evidence = []; disposeQuotaAdmission(); await boot([row({ freshness })]);
  expect(pause()).toBeNull(); expect(evidence).toEqual([]);
});
