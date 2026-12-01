import { quotaGateAccounts, type QuotaGateAccount } from '@domain/costs/quota-gate.js';
import { defaultQuotaRoute } from '@domain/costs/quota-window-evidence.js';
import { throttleKey } from '@domain/costs/throttle-key.js';
import { usageService } from '@domain/costs/usage-service.js';
import type { ProviderUsage } from '@domain/costs/usage-store.js';
import type { QueryParams, QuotaGateAccountInfo, QuotaHeldSession, SystemQuotaGate, UiServiceDeps } from '../types.js';

function usageNames(rows: readonly ProviderUsage[]): Map<string, string> {
  return new Map(rows.map((row) => [throttleKey(row.provider, row.route || defaultQuotaRoute(row.provider)), row.displayName]));
}

function withHeld(account: QuotaGateAccount, names: Map<string, string>, held: QuotaHeldSession[]): QuotaGateAccountInfo {
  const mine = held.filter((row) => row.key === account.key);
  return {
    ...account, displayName: names.get(account.key) ?? account.provider,
    heldSessions: mine.length, heldReports: mine.reduce((sum, row) => sum + row.reports, 0),
  };
}

/** Every account's gate, and the work the gates hold by session. */
export async function handleSystemQuotaGate(
  deps: UiServiceDeps, _params: QueryParams<'system.quotaGate'>,
): Promise<SystemQuotaGate> {
  const held = await deps.quotaHeld?.list() ?? [];
  const names = usageNames(await usageService.getStatus());
  return { accounts: quotaGateAccounts().map((account) => withHeld(account, names, held)), held };
}
