import type { AgentResult } from '@core/types/agent-types.js';
import { cachePrefixIdentity, noteCacheSession } from './cache-touch.js';
import { ContinuationPhase } from '../continuation-phase.js';
import { deferredResult, EngineInjections } from '../engine-injections.js';
import { RunEventQueue, toRunEvent, type RunEvent } from '../run-events.js';
import type { EngineRunOptions } from '../types.js';
import type { NormalizedEvent } from '../normalize/event-types.js';
import type {
  AgentCompactResult, Backend, BackgroundTurnSink,
  EngineRun, EngineSession, EngineSpec, InjectionAckSink, QuotaStopMessage, UserMessage,
} from '../types.js';
import {
  claudeTurnCallbacks,
  pushDerivedTurnEvents,
  type ClaudeTurnAccountingSource,
  type ClaudeTurnCallbacks,
} from './event-translator.js';

/**
 * Hooks the owning pool injects when it opens a session. Optional so a bare `open()` used by
 * tests and other callers can construct an engine without an owner.
 */
export interface ClaudeEngineOpenHooks {
  /** Forwarded to `ClaudeSession`: the session terminated itself (child close, idle timeout).
   *  The owner evicts only while the key still points at the session that closed. */
  onSelfClose?: (sessionKey: string, session: unknown) => void;
  /** Forwarded to `ClaudeSession`: a fatal stdin write failure left the session unusable. The
   *  owner must evict unconditionally, even if the pool has already moved on to a replacement. */
  onEvict?: (sessionKey: string, session: unknown) => void;
}

/**
 * The subset of `ClaudeSession` this engine drives, declared structurally so `adapter.ts` does not
 * have to widen its public surface by exporting the class. `ClaudeSession` satisfies it exactly.
 */
export interface ClaudeEngineSessionHost extends ClaudeTurnAccountingSource {
  readonly sessionId: string;
  sendMessage(text: string, options: ClaudeTurnCallbacks): Promise<AgentResult>;
  injectUserMessage(message: UserMessage): boolean;
  setInjectionAckSink(sink: InjectionAckSink): void;
  setBackgroundTurnSink(sink: BackgroundTurnSink): void;
  compact(): Promise<AgentCompactResult>;
  /** `ClaudeSession.close()` is synchronous (stdin end + grace timer); the engine wraps it. */
  close(): void;
  kill(): boolean;
  isAlive(): boolean;
}

/**
 * Claude's `EngineSession`. `run()` opens a RunEvent stream over a pooled `ClaudeSession`; the
 * turn's normalized events arrive through the callback bag
 * (`claudeTurnCallbacks`), the derived accounting through `pushDerivedTurnEvents`, and the run adds
 * only the `session_started` and terminating `phase` bookkeeping. `cancel()` ends a run's stream,
 * never the pooled session.
 */
export class ClaudeEngineSession implements EngineSession {
  readonly backend: Backend = 'claude';
  /** The pool's reuse key: the spawn compatibility serialized by `claudeCompatibilityIdentity`, so
   *  SessionEngines can compare plain strings. */
  readonly identity: string;
  private readonly session: ClaudeEngineSessionHost;
  private readonly spec: EngineSpec;
  private readonly cachePrefix: string;
  private cacheModel: string | null = null;
  /** Injection into the live run; Claude serves one turn at a time. */
  private readonly injections: EngineInjections;
  /** Only the first run of a session emits `session_started`, matching `spawn()`'s `started` flag. */
  private started = false;
  /** `identity` is passed in rather than computed here: it is derived from `adapter.ts`'s private
   *  `compatibilityFromOptions`, and importing that back would make `adapter.ts` ↔ `engine.ts` a
   *  runtime cycle. `ClaudeAdapter.open()` is the only constructor caller and supplies it. */
  constructor(
    session: ClaudeEngineSessionHost, spec: EngineSpec, identity: string,
    private readonly quotaStopMessage?: QuotaStopMessage,
  ) {
    this.session = session;
    this.spec = spec;
    this.cachePrefix = cachePrefixIdentity(spec);
    this.identity = identity;
    this.injections = new EngineInjections(session, 'claude-run-inj');
  }

  get backendSessionId(): string | null {
    return this.session.sessionId;
  }

  run(prompt: UserMessage, opts: EngineRunOptions): EngineRun {
    const queue = new RunEventQueue();
    this.cacheModel = null;
    const injections = this.beginRun(queue);
    const deferred = deferredResult();
    const settled = deferredResult();
    const phase = new ContinuationPhase(opts.awaitBackground, {
      push: (event) => queue.push(event),
      settleForeground: (result) => deferred.resolve(result),
      settleRun: (result) => { settled.resolve(result); deferred.resolve(result); },
      close: () => queue.close(),
    });
    injections.attachPhase(phase);
    this.attachBackgroundSink(phase);
    const push = (event: NormalizedEvent) => this.pushTurnEvent(event, opts, queue);
    void this.driveRun(prompt, push, queue, phase, deferred);
    deferred.promise.catch((error) => settled.reject(error));
    void deferred.promise.catch(() => undefined);
    void settled.promise.catch(() => undefined);
    return {
      events: { [Symbol.asyncIterator]: (): AsyncIterator<RunEvent> => ({ next: () => queue.next() }) },
      result: deferred.promise,
      settled: settled.promise,
      cancel: () => queue.close(),
    };
  }

  private beginRun(queue: RunEventQueue): ReturnType<EngineInjections['beginRun']> {
    const injections = this.injections.beginRun(queue);
    if (!this.started) {
      queue.push(toRunEvent({ type: 'session_started', sessionId: this.session.sessionId }, 'foreground'));
      this.started = true;
    }
    return injections;
  }

  private attachBackgroundSink(phase: ContinuationPhase): void {
    const sink = phase.sink();
    this.session.setBackgroundTurnSink({ ...sink,
      onAssistantText: (text, model, subagent) => {
        if (model && !subagent) this.cacheModel = model;
        sink.onAssistantText(text, model, subagent);
      },
      onResult: (result) => { this.noteCache(result); sink.onResult(this.quotaStopped(result)); },
    });
  }

  private pushTurnEvent(event: NormalizedEvent, opts: EngineRunOptions, queue: RunEventQueue): void {
    if (event.type === 'assistant_text' && event.model && !event.subagent) this.cacheModel = event.model;
    opts.onNormalizedEvent?.(event);
    if (event.type !== 'turn_complete') queue.push(toRunEvent(event, 'foreground'));
  }

  /** One run: the foreground turn, then the background phase it leaves behind. */
  private async driveRun(
    prompt: UserMessage,
    push: (event: NormalizedEvent) => void,
    queue: RunEventQueue,
    phase: ContinuationPhase,
    deferred: { resolve: (r: AgentResult) => void; reject: (e: unknown) => void },
  ): Promise<void> {
    let base: AgentResult;
    try {
      base = this.quotaStopped(await this.session.sendMessage(prompt.text, {
        attachments: prompt.attachments,
        ...claudeTurnCallbacks(push),
        onInputConsumed: (event) => queue.push(event),
      }));
      this.noteCache(base);
      pushDerivedTurnEvents(push, base, this.session);
    } catch (err: any) {
      this.failRun(err, push, queue, deferred);
      return;
    }
    queue.push({ type: 'foreground_result', result: base });
    phase.start(base);
  }

  private failRun(
    error: { cancelled?: boolean; message?: string }, push: (event: NormalizedEvent) => void,
    queue: RunEventQueue, deferred: { reject: (error: unknown) => void },
  ): void {
    if (!error?.cancelled) push({ type: 'error', message: String(error?.message ?? error), fatal: true });
    queue.push({ type: 'phase', phase: 'done', pendingBackground: 0, undeliveredBackground: 0 });
    queue.close();
    deferred.reject(error);
  }

  /** A turn the quota-stop hook ended is paused, not finished: it reports as rate-limited and
   *  resumes when the window resets, exactly like a turn the provider refused. */
  private quotaStopped(result: AgentResult): AgentResult {
    if (!result.hookStopped || result.rateLimited) return result;
    const message = this.quotaStopMessage?.(this.spec.route.connection);
    return message ? { ...result, rateLimited: true, rateLimitMessage: message } : result;
  }

  private noteCache(result: AgentResult): void {
    const usage = result.reportedAccounting;
    if (!usage?.usageReported || (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0) <= 0) return;
    noteCacheSession(this.session.sessionId, this.spec, this.cacheModel ?? usage.model, this.cachePrefix);
  }

  steer(msg: UserMessage, callerInjectionId?: string): { accepted: boolean; injectionId?: string } {
    return this.injections.steer(msg, callerInjectionId);
  }

  /** Push an out-of-band event into the live run's stream (a native subagent's rows, which keep
   *  arriving after the parent turn closed). False when no run is consuming events. */
  ingestExternal(event: RunEvent): boolean {
    return this.injections.pushOutOfBand(event);
  }

  /** Claude exposes no extension-UI response channel (`AgentRun.respondToDialog` returns false for
   *  the same reason); do not invent one. */
  respondToDialog(_dialogId: string, _payload: Record<string, unknown>): boolean {
    return false;
  }

  compact(): Promise<AgentCompactResult> {
    return this.session.compact();
  }

  async close(): Promise<void> {
    this.session.close();
  }

  kill(): boolean {
    return this.session.kill();
  }

  /** The pool's liveness test: a session that self-terminated must not be reused. */
  isAlive(): boolean {
    return this.session.isAlive();
  }
}
