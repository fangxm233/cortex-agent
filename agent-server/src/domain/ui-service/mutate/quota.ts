import { t } from '@core/i18n.js';
import { releaseQuota, restoreQuota } from '@domain/costs/quota-gate.js';
import type {
  MutateArgs, Result, SystemQuotaHeldDiscardReturn, SystemQuotaHeldSendReturn, SystemQuotaReleaseReturn,
  SystemQuotaRestoreReturn, UiServiceDeps,
} from '../types.js';

function failed(error: unknown): { ok: false; code: 'internal'; message: string } {
  return { ok: false, code: 'internal', message: t('ui.system.quotaActionFailed', { error: (error as Error)?.message || String(error) }) };
}

export async function handleSystemQuotaRelease(
  args: MutateArgs<'system.quotaRelease'>,
): Promise<Result<SystemQuotaReleaseReturn>> {
  try {
    const { override } = await releaseQuota(args.provider, args.route, args.until ?? null);
    return { ok: true, data: { until: override?.until ?? null } };
  } catch (error) { return failed(error); }
}

export async function handleSystemQuotaRestore(
  args: MutateArgs<'system.quotaRestore'>,
): Promise<Result<SystemQuotaRestoreReturn>> {
  try {
    return { ok: true, data: { restored: await restoreQuota(args.provider, args.route) } };
  } catch (error) { return failed(error); }
}

export async function handleSystemQuotaHeldSend(
  deps: UiServiceDeps, args: MutateArgs<'system.quotaHeldSend'>,
): Promise<Result<SystemQuotaHeldSendReturn>> {
  try {
    return { ok: true, data: { outcome: await deps.quotaHeld?.send(args.sessionId) ?? 'nothing' } };
  } catch (error) { return failed(error); }
}

export async function handleSystemQuotaHeldDiscard(
  deps: UiServiceDeps, args: MutateArgs<'system.quotaHeldDiscard'>,
): Promise<Result<SystemQuotaHeldDiscardReturn>> {
  try {
    return { ok: true, data: await deps.quotaHeld?.discard(args.sessionId) ?? { discarded: 0, resumeCancelled: false } };
  } catch (error) { return failed(error); }
}
