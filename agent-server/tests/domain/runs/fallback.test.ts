import { afterAll, afterEach, expect, test, vi } from 'vitest';
import type { QuotaPause } from '../../../src/domain/costs/quota-admission.js';
const quota = vi.hoisted(() => ({ pause: vi.fn((): QuotaPause | null => null) }));
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: quota.pause, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
import { loadThrottleHome } from './throttle-fixture.js';
const home = await loadThrottleHome('runs-provider-test');
const { configIsRateLimited, shouldSkipAttempt, attemptProvider, attemptAuthType } = await import('../../../src/domain/runs/fallback.js');
const selection = { backend: 'claude' as const, provider: null, model: 'sonnet', thinking: null, connection: 'subscription' };
afterAll(() => home.dispose());
afterEach(() => { home.rl._testReset(); quota.pause.mockReset(); });
test('unthrottled selection runs normally', () => {
  expect(configIsRateLimited(selection)).toBe(false);
  expect(shouldSkipAttempt(selection, {})).toBe(false);
});
test('only the selected route determines whether background work is blocked', async () => {
  await home.initThrottle(['subscription']);
  expect(configIsRateLimited(selection)).toBe(true);
  expect(shouldSkipAttempt(selection, {})).toBe(true);
  expect(configIsRateLimited({ ...selection, connection: 'api' })).toBe(false);
});
test('user-initiated runs bypass cached throttle state', async () => {
  await home.initThrottle(['subscription']);
  expect(shouldSkipAttempt(selection, { isUserInitiated: true })).toBe(false);
});
test('a person\'s turn goes past a hard quota block; other runs stop at it', () => {
  quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
  expect(shouldSkipAttempt(selection, { isUserInitiated: true })).toBe(false);
  expect(shouldSkipAttempt(selection, { isUserInitiated: false, quotaPurpose: 'human' })).toBe(false);
  expect(shouldSkipAttempt(selection, { quotaPurpose: 'automatic' })).toBe(true);
  expect(shouldSkipAttempt(selection, {})).toBe(true);
});
test('trusted quota purpose wins over legacy user flags; scheduled work is automatic', () => {
  shouldSkipAttempt(selection, { quotaPurpose: 'automatic', isUserInitiated: true });
  expect(quota.pause).toHaveBeenLastCalledWith(selection, 'automatic');
  shouldSkipAttempt(selection, { trigger: 'scheduled', isUserInitiated: true });
  expect(quota.pause).toHaveBeenLastCalledWith(selection, 'automatic');
  shouldSkipAttempt(selection, { isUserInitiated: false, trigger: 'user' });
  expect(quota.pause).toHaveBeenLastCalledWith(selection, 'automatic');
  shouldSkipAttempt(selection, {});
  expect(quota.pause).toHaveBeenLastCalledWith(selection, 'human');
});
test('provider attribution and credential classification use the selected backend', () => {
  expect(attemptProvider(selection)).toBe('anthropic');
  expect(attemptAuthType(selection)).toBe('oauth');
  expect(attemptAuthType({ ...selection, connection: 'api' })).toBe('api_key');
  const pi = { ...selection, backend: 'pi' as const, provider: 'deepseek', connection: null };
  expect(attemptProvider(pi)).toBe('deepseek');
  expect(attemptAuthType(pi)).toBeNull();
});

test('an existing threshold warning stops an automatic origin even with the legacy human flag', async () => {
  await home.initThrottle(['subscription']);
  expect(shouldSkipAttempt(selection, { quotaPurpose: 'automatic', isUserInitiated: true })).toBe(true);
  expect(shouldSkipAttempt(selection, { quotaPurpose: 'human', isUserInitiated: true })).toBe(false);
});
test('a child declared a person\'s work passes the throttle like the turn that started it', async () => {
  await home.initThrottle(['subscription']);
  expect(shouldSkipAttempt(selection, { isUserInitiated: false, quotaPurpose: 'human' })).toBe(false);
  expect(shouldSkipAttempt(selection, { isUserInitiated: false, quotaPurpose: 'automatic' })).toBe(true);
});
