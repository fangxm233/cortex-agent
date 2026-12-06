import { recordQuotaRejection } from '@domain/costs/quota-admission.js';

/** Direct maintenance CLIs do not share the turn reporter. Only their explicit quota-refusal
 * wording is conclusive; generic 429/RPM/outage/auth failures are not a quota window. The reset
 * text is not parsed: admission ends the latch at the window's measured reset or its span. */
export async function recordMaintenanceQuotaRejection(error: unknown, connection: string): Promise<void> {
  const text = error instanceof Error ? error.message : String(error);
  const hit = /you(?:'|’)ve hit (?:your )?(5-hour|weekly) limit/i.exec(text);
  if (!hit) return;
  await recordQuotaRejection({ status: 'rejected', rateLimitType: hit[1].toLowerCase() === 'weekly' ? 'seven_day' : 'five_hour' },
    { provider: 'anthropic', mode: connection });
}
