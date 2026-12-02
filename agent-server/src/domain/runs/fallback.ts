// Provider and credential attribution for the run's single engine selection.
import type { EngineSelection } from '../agents/engine-selection.js';
import { configIsRateLimited, resolveRateLimitProvider } from '../agents/provider-run-lifecycle.js';
import { findAccount, routeName, SUBSCRIPTION_CONNECTION } from '../connections/index.js';
import { quotaPauseFor } from '../costs/quota-admission.js';
import type { RunRequest } from './request.js';

export { configIsRateLimited, rateLimitedResult, resolveRateLimitProvider } from '../agents/provider-run-lifecycle.js';
export { isRetryableError, isRetryableResult } from './retryable-errors.js';

type AdmissionContext = Partial<Pick<RunRequest['context'],
  'quotaPurpose' | 'trigger' | 'executionKind' | 'isUserInitiated'>>;

const AUTOMATIC_TRIGGERS = new Set([
  'scheduled', 'monitor', 'external-signal', 'team-lead', 'worker-result', 'worker-question',
  'agent-result', 'resume', 'deferred',
]);

/** Trusted origin wins; legacy unclassified requests remain human for soft quota policy. */
export function runQuotaPurpose(context: AdmissionContext): 'human' | 'automatic' {
  if (context.quotaPurpose) return context.quotaPurpose;
  return context.isUserInitiated === false || context.executionKind === 'scheduled' || AUTOMATIC_TRIGGERS.has(context.trigger ?? '')
    ? 'automatic' : 'human';
}

/** A person's turn passes the throttle and soft policy, never a confirmed hard quota latch. A run
 *  not opened by a person passes the throttle only when it declares itself theirs (a child of a
 *  person's turn). */
export function shouldSkipAttempt(selection: EngineSelection, opts: AdmissionContext): boolean {
  const purpose = runQuotaPurpose(opts);
  if (quotaPauseFor(selection, purpose)) return true;
  const person = purpose === 'human' && (opts.isUserInitiated || opts.quotaPurpose === 'human');
  return !person && configIsRateLimited(selection);
}

export function attemptProvider(selection: Parameters<typeof resolveRateLimitProvider>[0]): string {
  return resolveRateLimitProvider(selection);
}

export function attemptAuthType(
  selection: Pick<EngineSelection, 'backend' | 'provider' | 'connection'>,
): 'oauth' | 'api_key' | null {
  if (selection.backend !== 'claude') return null;
  const route = routeName(selection);
  return route === SUBSCRIPTION_CONNECTION || attemptAccount(selection) ? 'oauth' : 'api_key';
}

/** The account a selection runs on; null for a provider's default login. */
export function attemptAccount(selection: Pick<EngineSelection, 'backend' | 'provider' | 'connection'>): string | null {
  const route = routeName(selection);
  return findAccount({ backend: selection.backend, id: route }) ? route : null;
}

export function attemptProviderOrNull(selection: EngineSelection): string | null {
  return selection.model ? resolveRateLimitProvider(selection) : null;
}
