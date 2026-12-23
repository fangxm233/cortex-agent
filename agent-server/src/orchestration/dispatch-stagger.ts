// The gap between held-work starts on one account after its window resets, so a reset does not
// re-trip the limit or flood the API. Kept across dispatch passes, and counted per account: one
// login's backlog never makes another's wait.
import { resolveRateLimitProvider } from '@domain/agents/provider-run-lifecycle.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { routeName } from '@domain/connections/index.js';
import { throttleKey } from '@domain/costs/throttle-key.js';

export const DISPATCH_STAGGER_MS = 30_000;

/** Work whose account cannot be read shares one key, which is the old global stagger. */
export const UNKNOWN_ACCOUNT = '*';

export class DispatchStagger {
  private readonly last = new Map<string, number>();

  constructor(private readonly gapMs = DISPATCH_STAGGER_MS, private readonly now: () => number = Date.now) {}

  /** Milliseconds to wait before the next start on `key`; 0 when it may start now. */
  waitFor(key: string): number {
    const at = this.last.get(key);
    return at === undefined ? 0 : Math.max(0, at + this.gapMs - this.now());
  }

  /** A turn actually started on `key`: the next one waits a full gap. */
  started(key: string): void {
    this.last.set(key, this.now());
  }

  /** The caller waited out `key`'s gap (its clock may not be the wall clock): it may start now. */
  served(key: string): void {
    this.last.delete(key);
  }
}

/** The one stagger every recovery pass shares. */
export const dispatchStagger = new DispatchStagger();

/** The account a selection runs on, as the throttle files it. */
export function selectionAccountKey(selection: EngineSelection): string {
  try {
    const provider = resolveRateLimitProvider(selection);
    return provider ? throttleKey(provider, routeName(selection)) : UNKNOWN_ACCOUNT;
  } catch {
    return UNKNOWN_ACCOUNT;
  }
}
