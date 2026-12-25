// Which logins their vendor refused to refresh. Claude Code records that in its own store (it blanks
// both tokens, see claudeLoginRejected); PI and the macOS keychain leave no trace, so the daemon
// remembers it here until that login works again. In memory only: after a restart the next refresh
// or run finds out again.

import { accountIdOf } from '@core/connections-file.js';

export interface LoginRef {
  backend: 'claude' | 'pi';
  provider: string;
  /** An account's id; absent or null is the provider's default login. */
  connection?: string | null;
}

const rejected = new Set<string>();

function loginKey(ref: LoginRef): string {
  return [ref.backend, ref.provider, accountIdOf(ref.connection) ?? ''].join('\u0000');
}

export function markLoginRejected(ref: LoginRef): void {
  rejected.add(loginKey(ref));
}

export function clearLoginRejected(ref: LoginRef): void {
  rejected.delete(loginKey(ref));
}

export function isLoginRejected(ref: LoginRef): boolean {
  return rejected.has(loginKey(ref));
}

const MAX_CAUSES = 5;

/** An error's message with those of its causes: PI wraps the vendor's answer. */
function errorChain(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; current && depth < MAX_CAUSES; depth++) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages.join('\n');
}

/** Whether a failed PI refresh was the vendor refusing the refresh token, as opposed to a network
 *  error, a rate limit or a server failure that a later try can get past. PI reports the vendor's
 *  answer as text, with its HTTP status written as `(401)` or `status=400`. A 403 can also be a
 *  proxy or a region block, which leaves the login good. */
export function isRefreshRejection(error: unknown): boolean {
  const text = errorChain(error);
  return /\binvalid_grant\b/i.test(text)
    || /(?:\(|\bstatus[= ])40[01]\b/i.test(text)
    || /^401\b/m.test(text);
}
