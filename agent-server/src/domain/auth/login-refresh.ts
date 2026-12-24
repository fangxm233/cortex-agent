// Refreshing a login's short-lived access token without running a conversation on it. Claude Code
// refreshes and stores its own tokens, so for a Claude login this only starts it (a refused login is
// blanked in Claude's store); PI's runtime refreshes when asked for the provider's auth. Cortex never handles either refresh token.

import {
  claudeLoginRejected, claudeLoginStale, claudeOwnsOAuthCredential, readClaudeStore, type ClaudeCredentialDeps,
} from '@core/claude-credentials.js';
import { accountIdOf } from '@core/connections-file.js';
import { createLogger } from '@core/log.js';
import { piAuthPath } from '../../agent-adapter/pi/defaults.js';
import { claudeAccountDir } from '../connections/claude-account-dir.js';
import { piAccountAuthPath } from '../connections/pi-account-dir.js';
import { readClaudeAuthStatus, renewClaudeAuth } from './cc-auth-cli.js';
import {
  clearLoginRejected, isRefreshRejection, markLoginRejected, type LoginRef,
} from './login-health.js';
import { loadPiRuntime, type LoadPiRuntimeOptions, type PiRuntimeLoadResult } from './pi-runtime.js';

const log = createLogger('login-refresh');

const CLI_TIMEOUT_MS = 45_000;
/** After a refresh that failed for a passing reason, automatic ones wait this long. */
export const AUTO_REFRESH_RETRY_MS = 10 * 60_000;

/**
 * `fresh`: the login works, refreshed or still valid. `rejected`: the vendor refused, so only a new
 * login helps. `failed`: it could not be refreshed now. `signed-out`: there is no login to refresh.
 */
export type RefreshOutcome = 'fresh' | 'rejected' | 'failed' | 'signed-out';

export interface LoginRefreshDeps {
  /** Has Claude Code renew the login in a config dir. */
  renewClaude?: (configDir: string | undefined) => Promise<void>;
  /** Asks Claude Code whether a config dir is signed in. */
  claudeStatus?: (configDir: string | undefined) => Promise<{ loggedIn: boolean }>;
  claude?: ClaudeCredentialDeps;
  loadRuntime?: (options: LoadPiRuntimeOptions) => Promise<PiRuntimeLoadResult>;
  /** Where an account keeps its login; its own directory by default. */
  claudeDir?: (id: string) => string;
  piAuth?: (id: string | null) => string;
  now?: () => number;
}

function claudeDepsFor(ref: LoginRef, deps: LoginRefreshDeps): ClaudeCredentialDeps {
  const account = accountIdOf(ref.connection);
  return account ? { ...deps.claude, claudeConfigDir: (deps.claudeDir ?? claudeAccountDir)(account) } : { ...deps.claude };
}

/** What Claude's store says once the CLI has had its turn. */
function claudeOutcome(store: ClaudeCredentialDeps): RefreshOutcome {
  if (claudeLoginRejected(store)) return 'rejected';
  if (!claudeOwnsOAuthCredential(store)) return 'signed-out';
  return claudeLoginStale(store) ? 'failed' : 'fresh';
}

async function refreshClaude(ref: LoginRef, deps: LoginRefreshDeps): Promise<RefreshOutcome> {
  const store = claudeDepsFor(ref, deps);
  const before = claudeOutcome(store);
  if (before === 'rejected' || before === 'signed-out') return before;
  const configDir = store.claudeConfigDir;
  const renew = deps.renewClaude ?? ((dir) => renewClaudeAuth({ configDir: dir, timeoutMs: CLI_TIMEOUT_MS }));
  const status = deps.claudeStatus ?? ((dir) => readClaudeAuthStatus({ configDir: dir, timeoutMs: CLI_TIMEOUT_MS }));
  try {
    await renew(configDir);
    // The macOS keychain is not read here, so for a login held there the command's word is all.
    const inKeychain = !readClaudeStore(store) && !claudeLoginRejected(store);
    if (inKeychain && !(await status(configDir)).loggedIn) return 'rejected';
  } catch (error) {
    log.warn(`Refreshing the Claude login '${ref.connection ?? 'default'}' failed: ${(error as Error).message}`);
    return claudeOutcome(store) === 'rejected' ? 'rejected' : 'failed';
  }
  return claudeOutcome(store);
}

function defaultPiAuth(id: string | null): string {
  return id ? piAccountAuthPath(id) : piAuthPath();
}

async function refreshPi(ref: LoginRef, deps: LoginRefreshDeps): Promise<RefreshOutcome> {
  const authPath = (deps.piAuth ?? defaultPiAuth)(accountIdOf(ref.connection));
  const loaded = await (deps.loadRuntime ?? loadPiRuntime)({ authPath });
  if (!loaded.available || !loaded.runtime.getAuth) return 'failed';
  if (!loaded.readStoredCredential(ref.provider, authPath)) return 'signed-out';
  try {
    return await loaded.runtime.getAuth(ref.provider) ? 'fresh' : 'failed';
  } catch (error) {
    // The vendor's answer can quote a token, so only what kind of failure it was is logged.
    const outcome = isRefreshRejection(error) ? 'rejected' : 'failed';
    log.warn(`Refreshing the ${ref.provider} login '${ref.connection ?? 'default'}' ended ${outcome}`);
    return outcome;
  }
}

/** Remember a refused login until it works again. */
export function noteRefreshOutcome(ref: LoginRef, outcome: RefreshOutcome): void {
  if (outcome === 'rejected') markLoginRejected(ref);
  else if (outcome !== 'failed') clearLoginRejected(ref);
}

const running = new Map<string, Promise<RefreshOutcome>>();
const retryAt = new Map<string, number>();

function refreshKey(ref: LoginRef): string {
  return [ref.backend, ref.provider, accountIdOf(ref.connection) ?? ''].join('\u0000');
}

/** Refresh one login now. Calls for the same login that overlap share one refresh. */
export function refreshLogin(ref: LoginRef, deps: LoginRefreshDeps = {}): Promise<RefreshOutcome> {
  const key = refreshKey(ref);
  const pending = running.get(key);
  if (pending) return pending;
  const refresh = (ref.backend === 'claude' ? refreshClaude(ref, deps) : refreshPi(ref, deps))
    .catch((error: unknown): RefreshOutcome => {
      log.warn(`Refreshing a ${ref.backend} login failed: ${(error as Error).message}`);
      return 'failed';
    })
    .then((outcome) => {
      noteRefreshOutcome(ref, outcome);
      if (outcome === 'failed') retryAt.set(key, (deps.now ?? Date.now)() + AUTO_REFRESH_RETRY_MS);
      else retryAt.delete(key);
      return outcome;
    })
    .finally(() => { running.delete(key); });
  running.set(key, refresh);
  return refresh;
}

/** Refresh a Claude login whose access token has expired, before something reads with it. Does
 *  nothing while the token is live, or shortly after a refresh that failed. */
export async function refreshStaleClaudeLogin(connection: string | null, deps: LoginRefreshDeps = {}): Promise<void> {
  const ref: LoginRef = { backend: 'claude', provider: 'anthropic', connection };
  if (!claudeLoginStale(claudeDepsFor(ref, deps))) return;
  if ((deps.now ?? Date.now)() < (retryAt.get(refreshKey(ref)) ?? 0)) return;
  await refreshLogin(ref, deps);
}

export function _resetLoginRefresh(): void {
  running.clear();
  retryAt.clear();
}
