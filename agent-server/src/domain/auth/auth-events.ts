import type { AuthErrorKind, EventBus } from '@events/index.js';
import { clearLoginRejected, markLoginRejected } from './login-health.js';

const AUTH_ERROR_PATTERNS: ReadonlyArray<readonly [RegExp, AuthErrorKind]> = [
  [/(?:\blogin_required\b|please\s+run\s+\/login\b)/i, 'login_required'],
  [/(?:\boauth_expired\b|oauth\s+(?:token|session)\s+(?:has\s+)?expired\b)/i, 'oauth_expired'],
  [/(?:\bauthentication_error\b|\bauthentication\b|\binvalid[_ -]api[_ -]key\b|\binvalid\s+x-api-key\b)/i, 'invalid_api_key'],
  [/(?:\bunauthorized\b|\b401\b)/i, 'unauthorized'],
  [/\binvalid_grant\b/i, 'invalid_grant'],
];

/** Failures that mean the login itself is over, not only the token one request carried. */
const LOGIN_OVER: ReadonlySet<AuthErrorKind> = new Set<AuthErrorKind>(['oauth_expired', 'invalid_grant']);

let eventBus: EventBus | null = null;
const pendingRecovery = new Set<string>();

type AuthBackend = 'claude' | 'pi';
type AuthType = 'oauth' | 'api_key' | null;

function pairKey(backend: AuthBackend, provider: string, connection?: string | null): string {
  return connection ? `${backend}:${provider}:${connection}` : `${backend}:${provider}`;
}

export function classifyAuthError(message: string): AuthErrorKind | null {
  for (const [pattern, kind] of AUTH_ERROR_PATTERNS) {
    if (pattern.test(message)) return kind;
  }
  return null;
}

export function initAuthEvents(bus: EventBus | null): void {
  eventBus = bus;
  pendingRecovery.clear();
}

export function publishAuthRequired(input: {
  backend: AuthBackend;
  provider: string;
  /** The account that failed; absent or null is the provider's default login. */
  connection?: string | null;
  authType: AuthType;
  kind: AuthErrorKind;
  channel: string | null;
  sessionId: string | null;
}): void {
  if (input.authType === 'oauth' && LOGIN_OVER.has(input.kind)) markLoginRejected(input);
  if (!eventBus) return;
  pendingRecovery.add(pairKey(input.backend, input.provider, input.connection));
  eventBus.publish({ type: 'auth.required', ...input });
}

export function publishAuthRecovered(input: {
  backend: AuthBackend;
  provider: string;
  connection?: string | null;
}): void {
  clearLoginRejected(input);
  if (!eventBus || !pendingRecovery.delete(pairKey(input.backend, input.provider, input.connection))) return;
  eventBus.publish({ type: 'auth.recovered', ...input });
}
