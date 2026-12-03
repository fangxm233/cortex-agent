import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

interface TurnEndEvent {
  toolResults?: unknown[];
}

interface AbortContext {
  abort(): void;
}

/** Whether this session's turn stops now, and why; null to run on. */
export type QuotaStopCheck = () => string | null;

/**
 * The quota stop at PI's tool boundary, the in-process twin of Claude's PostToolUse hook. `turn_end`
 * fires once every tool of the turn has finished and its result is persisted, so aborting there
 * interrupts no tool: it only cancels the provider request the results would have triggered. A turn
 * without tool results ends by itself and is left alone.
 *
 * Best-effort like the quota probe: a throwing check would surface as an `extension_error`, so a
 * broken one simply lets the turn run on.
 */
export function createQuotaStop(check: QuotaStopCheck, onStop?: (reason: string) => void): ExtensionFactory {
  return (pi) => {
    pi.on('turn_end', (event: TurnEndEvent, ctx: AbortContext) => {
      if (!event?.toolResults?.length) return undefined;
      const reason = safeCheck(check);
      if (!reason) return undefined;
      onStop?.(reason);
      ctx.abort();
      return undefined;
    });
  };
}

function safeCheck(check: QuotaStopCheck): string | null {
  try {
    return check();
  } catch {
    return null;
  }
}
