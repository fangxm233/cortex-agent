import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { initQuotaAdmission, disposeQuotaAdmission, quotaPauseFor } from '../../src/domain/costs/quota-admission.js';
import { recordMaintenanceQuotaRejection } from '../../src/orchestration/maintenance-quota.js';
const selection = { backend: 'claude', provider: null, connection: 'subscription', model: 'haiku', thinking: null } as const;
afterEach(disposeQuotaAdmission);
async function boot() { await initQuotaAdmission({ persistence: { load: async () => [], save: async () => {} }, loadUsage: async () => [] }); }
test('a maintenance quota refusal latches its exact account without inventing a reset', async () => {
  await boot();
  await recordMaintenanceQuotaRejection(new Error("refresh failed: You've hit your weekly limit · resets 12pm"), 'subscription');
  assert.equal(quotaPauseFor(selection, 'maintenance')?.kind, 'hard');
  assert.deepEqual(quotaPauseFor(selection, 'human')?.windows, [{ type: 'seven_day', resetsAt: null }]);
  assert.equal(quotaPauseFor({ ...selection, connection: 'school' }, 'human'), null);
});
test('generic RPM, outage, authentication and network errors cannot become quota latches', async () => {
  await boot();
  for (const text of ['429 too many requests', '529 overloaded', 'authentication failed', 'ECONNRESET']) {
    await recordMaintenanceQuotaRejection(new Error(text), 'subscription');
  }
  assert.equal(quotaPauseFor(selection, 'maintenance'), null);
});
