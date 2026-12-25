// A conversation's login can stop being usable: Anthropic refuses to refresh it, or it was logged
// out. The run then goes on with another login of the provider (see resolveSelection), and this
// module says which login it stood in for, so the chat can tell the user once.

import { claudeLoginRejected } from '@core/claude-credentials.js';
import type { EngineSelection } from '../agents/engine-selection.js';
import { SUBSCRIPTION_CONNECTION, findAccount } from '../connections/index.js';

export interface LoginFallbackDeps {
  findAccount?: (ref: { backend: 'claude' | 'pi'; id: string }) => { label: string } | null;
  /** Whether the subscription's login is on record but refused. */
  subscriptionRejected?: () => boolean;
}

/** The login a selection asks for when it is one that can be signed in again. A Claude selection
 *  naming none runs on the subscription first, so a refused subscription is what it asked for. */
function wantedLogin(chosen: EngineSelection, deps: LoginFallbackDeps): { id: string; label: string } | null {
  const subscription = { id: SUBSCRIPTION_CONNECTION, label: 'Claude subscription' };
  if (chosen.backend === 'claude' && (chosen.connection ?? SUBSCRIPTION_CONNECTION) === SUBSCRIPTION_CONNECTION) {
    return (deps.subscriptionRejected ?? claudeLoginRejected)() ? subscription : null;
  }
  if (!chosen.connection) return null;
  const account = (deps.findAccount ?? findAccount)({ backend: chosen.backend, id: chosen.connection });
  return account ? { id: chosen.connection, label: account.label } : null;
}

/** The label of the login `chosen` asks for, when the run uses another of the same provider; null
 *  when it runs where it was meant to, or the choice was an account that no longer exists. */
export function loginStoodInFor(
  chosen: EngineSelection | null, effective: EngineSelection, deps: LoginFallbackDeps = {},
): string | null {
  if (!chosen || chosen.backend !== effective.backend || chosen.provider !== effective.provider) return null;
  // With no Claude login left there is nothing the run could have moved to.
  if (effective.backend === 'claude' && effective.connection === null) return null;
  const wanted = wantedLogin(chosen, deps);
  return wanted && wanted.id !== effective.connection ? wanted.label : null;
}

const announced = new Map<string, string>();

/** Whether a stand-in is news on this channel: once per pair, until the conversation is back on
 *  its own login. */
export function announceLoginFallback(channel: string, pair: { from: string; to: string } | null): boolean {
  if (!pair) {
    announced.delete(channel);
    return false;
  }
  const key = `${pair.from}\u0000${pair.to}`;
  if (announced.get(channel) === key) return false;
  announced.set(channel, key);
  return true;
}

export function _resetLoginFallbackAnnouncements(): void {
  announced.clear();
}
