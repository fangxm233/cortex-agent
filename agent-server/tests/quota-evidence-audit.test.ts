import { afterEach, beforeEach, expect, test } from 'vitest';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import { QuotaEvidenceAudit, type QuotaEvidenceAuditEntry } from '../src/domain/costs/quota-evidence-audit.js';
import type { QuotaWindowEvidence } from '../src/domain/costs/quota-window-evidence.js';
import type { ProviderUsage } from '../src/domain/costs/usage-store.js';

const NOW = 1_800_000_000_000;
const measurement: QuotaWindowEvidence = { provider: 'anthropic', route: 'work', type: 'five_hour', utilization: 0.89,
  observedAt: NOW, resetsAt: NOW / 1000 + 300, source: 'live' };
const row: ProviderUsage = { provider: 'anthropic', route: 'work', billing: 'subscription', displayName: 'Claude', modes: ['work'],
  freshness: 'live', observedAt: NOW / 1000, windows: [], note: 'private authentication details' };
beforeEach(async () => { await updateSettings({ providerRateLimits: { anthropic: { enabled: true, threshold: 0.8 } } }); });
afterEach(() => { resetSettingsForTests(); rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true }); });
function setup() {
  const events: QuotaEvidenceAuditEntry[] = [];
  return { events, audit: new QuotaEvidenceAudit(event => events.push(event)) };
}

test('unchanged measurements do not spam logs, while freshness transitions retain the real evidence', () => {
  const { audit, events } = setup();
  audit.record([measurement], [row], NOW);
  audit.record([{ ...measurement, observedAt: NOW + 1_000 }], [{ ...row, observedAt: NOW / 1000 + 1 }], NOW + 1_000);
  expect(events).toHaveLength(1);
  audit.record([measurement], [{ ...row, freshness: 'stale', windows: [{ type: 'five_hour', utilization: 0.1, resetsAt: null }] }], NOW);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ phase: 'durable', utilization: 0.89, threshold: 0.8, freshness: 'stale', status: 'above-threshold' });
  expect(JSON.stringify(events)).not.toContain('private authentication details');
});
test('pending low measurements do not claim durable recovery; live recovery and reset remain distinct', () => {
  const { audit, events } = setup(); const low = { ...measurement, observedAt: NOW + 1_000, utilization: 0.1 };
  audit.record([measurement], [row], NOW);
  audit.record([low], [row], NOW, 'pending');
  expect(events[1]).toMatchObject({ phase: 'pending', reason: 'awaiting-durable-evidence' });
  audit.record([low], [row], NOW);
  expect(events[2]).toMatchObject({ phase: 'durable', status: 'below-threshold', reason: 'last-known-below-threshold' });
  audit.record([measurement], [row], NOW + 300_000);
  expect(events[3]).toMatchObject({ status: 'reset-elapsed', reason: 'known-reset' });
});
test('policy changes are labeled once and do not masquerade as reset', async () => {
  const { audit, events } = setup(); audit.record([measurement], [row], NOW);
  await updateSettings({ providerRateLimits: { anthropic: { enabled: true, threshold: 0.95 } } });
  audit.record([measurement], [row], NOW); audit.record([measurement], [row], NOW);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ status: 'below-threshold', reason: 'soft-policy-change', threshold: 0.95 });
});
