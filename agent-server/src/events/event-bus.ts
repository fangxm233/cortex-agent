import { createLogger } from '@core/log.js';
import type { CortexEvent, CortexEventInput } from './event-types.js';

const log = createLogger('event-bus');

export interface Subscription {
  unsubscribe(): void;
}

type AnyHandler = (e: CortexEvent) => void | Promise<void>;

interface HandlerEntry {
  matchType: string;  // event type string or '*'
  handler: AnyHandler;
  /** Registration order across the typed and the wildcard lists. */
  seq: number;
}

export class EventBus {
  /** Subscriptions by event type, so publish visits only the handlers it calls. */
  private _byType = new Map<string, HandlerEntry[]>();
  private _wildcard: HandlerEntry[] = [];
  private _seq = 0;
  private _closeHooks: Array<() => Promise<void>> = [];
  /** Guard against re-entrant event-bus.handler-failed loops. */
  private _inHandlerFailed = false;

  /**
   * Subscribe to a specific event type or '*' for all events.
   * Handlers are called in subscription-registration order on publish.
   *
   * Overloads narrow `e` to the matching variant when a specific K is given;
   * the '*' form receives the full CortexEvent union.
   */
  subscribe<K extends CortexEvent['type']>(
    type: K,
    handler: (e: Extract<CortexEvent, { type: K }>) => void | Promise<void>,
  ): Subscription;
  subscribe(
    type: '*',
    handler: (e: CortexEvent) => void | Promise<void>,
  ): Subscription;
  subscribe(type: string, handler: AnyHandler): Subscription {
    const entry: HandlerEntry = { matchType: type, handler, seq: this._seq++ };
    const list = this._listFor(type, true)!;
    list.push(entry);
    return {
      unsubscribe: () => {
        // Replace rather than splice, so a publish already iterating its snapshot is unaffected.
        const current = this._listFor(type, false);
        if (!current) return;
        const next = current.filter((candidate) => candidate !== entry);
        if (type === '*') this._wildcard = next;
        else if (next.length > 0) this._byType.set(type, next);
        else this._byType.delete(type);
      },
    };
  }

  private _listFor(type: string, create: boolean): HandlerEntry[] | undefined {
    if (type === '*') return this._wildcard;
    let list = this._byType.get(type);
    if (!list && create) this._byType.set(type, list = []);
    return list;
  }

  /** The handlers for one event, typed and wildcard merged back into registration order. */
  private _matching(type: string): HandlerEntry[] {
    const typed = this._byType.get(type) ?? [];
    const wild = this._wildcard;
    if (wild.length === 0) return typed.slice();
    if (typed.length === 0) return wild.slice();
    const merged: HandlerEntry[] = [];
    let i = 0;
    let j = 0;
    while (i < typed.length || j < wild.length) {
      if (j >= wild.length || (i < typed.length && typed[i]!.seq < wild[j]!.seq)) merged.push(typed[i++]!);
      else merged.push(wild[j++]!);
    }
    return merged;
  }

  /**
   * Publish an event.  `ts` defaults to `new Date().toISOString()` when the caller
   * omits it; a caller-provided `ts` is preserved (allows two subsystems to share
   * a single timestamp for the same logical moment — e.g. conversation-history +
   * session.message event used for client-side de-dup).
   *
   * Fan-out is synchronous: all matching handlers are called in subscription order
   * before publish() returns.  If a handler returns a Promise it is fire-and-forget
   * (errors are caught and logged).  If a handler throws synchronously the error is
   * logged and an `event-bus.handler-failed` meta-event is published; the remaining
   * handlers continue to run.
   */
  publish(e: CortexEventInput & { ts?: string }): void {
    const event = { ts: new Date().toISOString(), ...e } as CortexEvent;

    // Snapshot to avoid mutation during iteration (unsubscribe inside a handler is safe)
    const entries = this._matching(event.type);

    for (const entry of entries) {
      let result: void | Promise<void>;
      try {
        result = entry.handler(event);
      } catch (err) {
        log.error(`handler for "${entry.matchType}" threw:`, err);
        this._emitHandlerFailed(entry.matchType, err);
        continue;
      }

      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>).catch((err) => {
          log.error(`async handler for "${entry.matchType}" rejected:`, err);
        });
      }
    }
  }

  private _emitHandlerFailed(handlerType: string, err: unknown): void {
    if (this._inHandlerFailed) return; // prevent re-entrant loops
    this._inHandlerFailed = true;
    try {
      this.publish({
        type: 'event-bus.handler-failed',
        handlerType,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this._inHandlerFailed = false;
    }
  }

  /**
   * Register a hook called by close().  EventLogger uses this to flush its buffer
   * before the process exits on SIGTERM.
   */
  registerCloseHook(fn: () => Promise<void>): void {
    this._closeHooks.push(fn);
  }

  /**
   * Flush all registered close hooks (e.g., EventLogger buffer drain).
   * Called from the app.ts SIGTERM handler alongside repo flushes.
   */
  async close(): Promise<void> {
    await Promise.allSettled(this._closeHooks.map((fn) => fn()));
  }
}
