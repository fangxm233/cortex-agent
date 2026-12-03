import type { RateLimitSource } from '@domain/costs/rate-limit-throttle.js';
import type { ProviderUsage, UsageStore } from '@domain/costs/usage-store.js';
import type { CodexQuotaReading } from '@core/codex-quota.js';

/** Signature of the throttle entry point. Always injected: which throttle a reading activates and
 *  which store it lands in are the host's decisions, and an adapter that defaulted to the daemon's
 *  singletons would let a trial write the real ones (D10). */
type SubmitRateLimit = (
  info: { status?: string; rateLimitType: string; rateLimitLabel?: string; utilization: number; resetsAt: number },
  source: RateLimitSource,
) => Promise<void>;

type UsageWriter = Pick<UsageStore, 'update'>;

export interface CodexQuotaSinkDeps {
  submit: SubmitRateLimit;
  usageStore: UsageWriter;
  now?: () => number;
}

const DISPLAY_NAMES: Record<string, string> = {
  'openai-codex': 'OpenAI Codex',
};

/**
 * Resolve the two keys the dispatch gate looks a throttle up by. `configIsRateLimited` asks
 * `isProviderModeRateLimited(resolveRateLimitProvider(config), routeName(selection))`, so a reading
 * filed under any other pair would be recorded and then never consulted. The provider mirrors
 * `resolveRateLimitProvider` (selection provider, else the backend name); the route is the
 * selection's account, else — the provider's default login — the provider itself.
 */
export function resolveQuotaSource(
  route: { provider?: string | null; connection?: string | null },
): RateLimitSource {
  const provider = route.provider || 'pi';
  const mode = route.connection || provider;
  return { provider, displayName: DISPLAY_NAMES[provider] ?? provider, mode };
}

function providerUsage(
  reading: CodexQuotaReading,
  source: RateLimitSource,
  observedAtMs: number,
): ProviderUsage {
  return {
    provider: source.provider,
    displayName: source.displayName,
    modes: source.mode ? [source.mode] : [],
    windows: reading.windows.map((window) => ({ ...window })),
    observedAt: Math.floor(observedAtMs / 1000),
    freshness: 'stale',
    // Quota windows only exist for plan-backed traffic, so this row is the provider's
    // subscription row — it must share a key with the one usage collection composes.
    billing: 'subscription',
    // An account's reading lands on the account's own row.
    ...(source.mode && source.mode !== source.provider ? { route: source.mode } : {}),
  };
}

/** A refused request (429) whose headers show a spent window is a confirmed quota rejection of that
 *  window; a 429 below 100% is a rate limit, not exhaustion, and reports no status. */
function rejected(reading: CodexQuotaReading, window: CodexQuotaReading['windows'][number]): boolean {
  return reading.status === 429 && window.utilization >= 1;
}

async function submitWindows(
  reading: CodexQuotaReading,
  source: RateLimitSource,
  submit: SubmitRateLimit,
): Promise<void> {
  for (const window of reading.windows) {
    await submit(
      {
        ...(rejected(reading, window) ? { status: 'rejected' } : {}),
        rateLimitType: window.type,
        ...(window.label ? { rateLimitLabel: window.label } : {}),
        utilization: window.utilization,
        resetsAt: window.resetsAt,
      },
      source,
    );
  }
}

/** Persist every observation while preserving the throttle's sequential submission behavior. */
export async function reportCodexQuota(
  reading: CodexQuotaReading,
  source: RateLimitSource,
  deps: CodexQuotaSinkDeps,
): Promise<void> {
  const persisted = deps.usageStore
    .update(providerUsage(reading, source, (deps.now ?? Date.now)()))
    .then(() => null, (error: unknown) => ({ error }));
  let submitError: unknown;
  try {
    await submitWindows(reading, source, deps.submit);
  } catch (error) {
    submitError = error;
  }
  const persistError = await persisted;
  if (submitError !== undefined) throw submitError;
  if (persistError) throw persistError.error;
}
