// Refreshing a login: Claude Code renews its own tokens and leaves the outcome in its store, PI's
// runtime renews on request, and a refused login is remembered until it works again. Every
// credential here is made up.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeLoginRejected, claudeLoginStale } from '../../../src/core/claude-credentials.js';
import { loadCodexCredentials } from '../../../src/domain/auth/codex-credentials.js';
import { publishAuthRecovered, publishAuthRequired } from '../../../src/domain/auth/auth-events.js';
import { clearLoginRejected, isLoginRejected, isRefreshRejection, type LoginRef } from '../../../src/domain/auth/login-health.js';
import {
  AUTO_REFRESH_RETRY_MS, _resetLoginRefresh, refreshLogin, refreshStaleClaudeLogin, type LoginRefreshDeps,
} from '../../../src/domain/auth/login-refresh.js';
import type { PiModelRuntime, PiRuntimeLoadResult } from '../../../src/domain/auth/pi-runtime.js';

const NOW = 1_900_000_000_000;
const CLAUDE: LoginRef = { backend: 'claude', provider: 'anthropic', connection: 'school' };
const CODEX: LoginRef = { backend: 'pi', provider: 'openai-codex', connection: 'team' };
const EXPIRED = { accessToken: 'old', refreshToken: 'r', expiresAt: NOW - 1 };
const FRESH = { accessToken: 'new', refreshToken: 'r2', expiresAt: NOW + 3_600_000 };
const BLANKED = { accessToken: '', refreshToken: '', expiresAt: 0, subscriptionType: 'max' };

let dir: string;
const write = (login: object | null) => fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify(login ? { claudeAiOauth: login } : {}));
const store = () => ({ claudeConfigDir: dir, now: () => NOW, env: {} });

/** A Claude Code that leaves the store the way a renewal with this outcome would. */
function claudeDeps(after: object | null): LoginRefreshDeps & { renewClaude: ReturnType<typeof vi.fn> } {
  return {
    claude: { now: () => NOW, env: {} }, claudeDir: () => dir, now: () => NOW,
    renewClaude: vi.fn(async () => { if (after) write(after); }),
    claudeStatus: async () => { throw new Error('only a keychain login is asked about'); },
  };
}

function piDeps(getAuth: () => Promise<unknown>, stored = true): LoginRefreshDeps {
  return {
    piAuth: () => '/fixture/auth.json', now: () => NOW,
    loadRuntime: async () => ({
      available: true, version: 't', entry: 't', error: null, runtime: { getAuth } as unknown as PiModelRuntime,
      readStoredCredential: () => (stored ? { type: 'oauth', access: 'a', refresh: 'r', expires: 0 } : undefined),
    } as PiRuntimeLoadResult),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-login-refresh-'));
  _resetLoginRefresh();
  clearLoginRejected(CLAUDE);
  clearLoginRejected(CODEX);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('what Claude Code leaves in its store', () => {
  it('tells an expired, a refused and a signed-out login apart', () => {
    const state = () => [claudeLoginStale(store()), claudeLoginRejected(store())];
    expect(state()).toEqual([false, false]);
    write(EXPIRED);
    expect(state()).toEqual([true, false]);
    write(FRESH);
    expect(state()).toEqual([false, false]);
    write(BLANKED);
    expect(state()).toEqual([false, true]);
    write(null);
    expect(state()).toEqual([false, false]);
  });
});

describe('refreshing a Claude login', () => {
  it('has Claude Code renew an expired token on the account\'s own config dir', async () => {
    write(EXPIRED);
    const deps = claudeDeps(FRESH);
    expect(await refreshLogin(CLAUDE, deps)).toBe('fresh');
    expect(deps.renewClaude).toHaveBeenCalledWith(dir);
  });

  it('reports a refused login, a passing failure and a signed-out account', async () => {
    write(EXPIRED);
    expect(await refreshLogin(CLAUDE, claudeDeps(BLANKED))).toBe('rejected');
    expect(isLoginRejected(CLAUDE)).toBe(true);
    write(EXPIRED);
    expect(await refreshLogin(CLAUDE, claudeDeps(null))).toBe('failed');
    write(null);
    const signedOut = claudeDeps(null);
    expect(await refreshLogin(CLAUDE, signedOut)).toBe('signed-out');
    expect(signedOut.renewClaude).not.toHaveBeenCalled();
  });

  it('shares one refresh between callers that overlap', async () => {
    write(EXPIRED);
    const deps = claudeDeps(FRESH);
    expect(await Promise.all([refreshLogin(CLAUDE, deps), refreshLogin(CLAUDE, deps)])).toEqual(['fresh', 'fresh']);
    expect(deps.renewClaude).toHaveBeenCalledTimes(1);
  });

  it('renews before a usage read only when the token has expired, and waits after a failure', async () => {
    write(FRESH);
    const deps = claudeDeps(null);
    await refreshStaleClaudeLogin('school', deps);
    expect(deps.renewClaude).toHaveBeenCalledTimes(0);
    write(EXPIRED);
    await refreshStaleClaudeLogin('school', deps);
    await refreshStaleClaudeLogin('school', deps);
    expect(deps.renewClaude).toHaveBeenCalledTimes(1);
    await refreshStaleClaudeLogin('school', { ...deps, now: () => NOW + AUTO_REFRESH_RETRY_MS });
    expect(deps.renewClaude).toHaveBeenCalledTimes(2);
  });
});

describe('refreshing a PI login', () => {
  it('asks PI for the provider\'s auth and remembers a refusal until the login works again', async () => {
    const refused = new Error('OAuth refresh failed', { cause: new Error('OpenAI Codex token refresh failed (401): {}') });
    expect(await refreshLogin(CODEX, piDeps(async () => { throw refused; }))).toBe('rejected');
    expect(isLoginRejected(CODEX)).toBe(true);
    expect(isLoginRejected({ ...CODEX, connection: null })).toBe(false);
    expect(await refreshLogin(CODEX, piDeps(async () => { throw new Error('fetch failed'); }))).toBe('failed');
    expect(isLoginRejected(CODEX)).toBe(true);
    expect(await refreshLogin(CODEX, piDeps(async () => ({ auth: {} })))).toBe('fresh');
    expect(isLoginRejected(CODEX)).toBe(false);
    expect(await refreshLogin(CODEX, piDeps(async () => ({ auth: {} }), false))).toBe('signed-out');
  });

  it('a Codex usage read notes the refusal too', async () => {
    const runtime = {
      getProviderAuthStatus: () => ({ configured: true }),
      getAuth: async () => { throw new Error('token refresh failed: invalid_grant'); },
    } as unknown as PiModelRuntime;
    await expect(loadCodexCredentials({
      authPath: '/fixture/auth.json', connection: 'team',
      loadRuntime: async () => ({ available: true, version: 't', entry: 't', error: null, runtime, readStoredCredential: () => undefined }),
    })).rejects.toThrow('invalid_grant');
    expect(isLoginRejected(CODEX)).toBe(true);
  });
});

describe('a run that finds the login refused', () => {
  it('marks it until a run on it succeeds; a missing key is not a refusal', () => {
    const failure = { ...CODEX, backend: 'pi' as const, authType: 'oauth' as const, channel: null, sessionId: null };
    publishAuthRequired({ ...failure, kind: 'login_required' });
    expect(isLoginRejected(CODEX)).toBe(false);
    publishAuthRequired({ ...failure, kind: 'invalid_grant' });
    expect(isLoginRejected(CODEX)).toBe(true);
    publishAuthRecovered(CODEX);
    expect(isLoginRejected(CODEX)).toBe(false);
  });
});

describe('which failures mean the login is over', () => {
  it.each([
    ['invalid_grant', true], ['token refresh failed (401): {}', true], ['request failed status=400', true],
    ['fetch failed', false], ['token refresh failed (429)', false], ['token refresh failed (500)', false],
    ['token refresh failed (403): blocked', false],
  ])('%s → %s', (message, over) => {
    expect(isRefreshRejection(new Error(message))).toBe(over);
  });
});
