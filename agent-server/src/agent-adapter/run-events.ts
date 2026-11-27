import type {
  AgentResult, ChatNoticeLevel, ContextUsage, NoticeAction, TodoSnapshot, ToolResultImage,
} from '@core/types/agent-types.js';
import type { TranscriptPosition } from '@core/types/transcript-anchor.js';
import type { NormalizedEvent, ToolUseSubagent } from './normalize/event-types.js';

/** Where in the run's lifetime an event was produced.
 *  - `foreground` — the awaited turn the caller asked for.
 *  - `background` — a continuation turn the backend opened after the foreground result
 *    (Claude background tasks, PI deferred completion, post-result injected messages).
 *  - `done` — terminal bookkeeping after every background task has settled. */
export type RunPhase = 'foreground' | 'background' | 'done';

/** The one event union every run produces. Passthrough kinds keep the exact field names of the
 *  `NormalizedEvent` member they translate from and add a `phase` tag; the remaining kinds are the
 *  run's own vocabulary (dialogs, injections, accounting, terminal results). */
export type RunEvent =
  | { type: 'engine_started'; backendSessionId: string; sessionFile?: string }
  /** Once per run, when its opening user input is consumed by the backend runtime. This is not
   *  provider acceptance or successful generation; startup and writes alone do not emit it. */
  | { type: 'input_consumed'; backendSessionId?: string; position?: TranscriptPosition }
  | { type: 'phase'; phase: RunPhase; pendingBackground: number; undeliveredBackground: number }
  | {
      type: 'assistant_text'; text: string; blockId?: string; model?: string | null;
      subagent?: ToolUseSubagent; phase: RunPhase;
      // Notices are synthesized by the run layer (rate-limit hold, compaction) and reach the
      // transcript through the same `onAssistantMessage` callback as ordinary prose. They are part
      // of the event so the transcript sink can persist/publish them identically; `NormalizedEvent`
      // never sets them.
      noticeLevel?: ChatNoticeLevel; noticeAction?: NoticeAction;
    }
  | { type: 'assistant_delta'; text: string; blockId: string; phase: RunPhase }
  | { type: 'assistant_thinking'; text: string; blockId?: string; phase: RunPhase }
  | { type: 'assistant_thinking_delta'; text: string; blockId: string; phase: RunPhase }
  | {
      type: 'tool_use'; toolUseId: string; name: string; input: unknown;
      subagent?: ToolUseSubagent; phase: RunPhase;
    }
  | {
      type: 'tool_result'; toolUseId: string; ok: boolean; content: string;
      subagent?: ToolUseSubagent; phase: RunPhase;
      /** See `NormalizedEvent` tool_result: in memory only, until the transcript sink files it. */
      images?: ToolResultImage[];
    }
  | { type: 'todo_update'; toolUseId: string; snapshot: TodoSnapshot; phase: RunPhase }
  // Finished background tasks re-invoked the model and opened a background turn. Emitted before
  // anything that turn says, so the transcript can mark where the agent was woken.
  | { type: 'background_wake'; summaries: string[]; phase: RunPhase }
  | ({ type: 'context_usage'; phase: RunPhase } & ContextUsage)
  | { type: 'context_compacted'; trigger: string; preTokens?: number; phase: RunPhase }
  | { type: 'model_fallback'; originalModel: string; fallbackModel: string; phase: RunPhase }
  | { type: 'api_retry'; attempt: number; error: string | null; phase: RunPhase }
  | {
      type: 'subagent_activity'; parentToolUseId: string; subagentType: string | null;
      kind: 'assistant' | 'tool_result'; phase: RunPhase;
    }
  | {
      type: 'subagent_end'; parentToolUseId: string;
      status: 'completed' | 'failed' | 'killed'; phase: RunPhase;
    }
  | { type: 'plan_written'; toolUseId: string; path: string; content: string; phase: RunPhase }
  | {
      type: 'dialog_request'; dialogId: string;
      kind: 'ask_user' | 'plan_approval' | 'select' | 'confirm' | 'input'; payload: unknown;
    }
  | { type: 'injection_delivered'; injectionId: string; foldedIntoTurn: boolean; position?: TranscriptPosition }
  | { type: 'injection_rejected'; injectionId: string; reason: string }
  // provider/mode are optional only because PI's normalized `rate_limit` event carries neither;
  // Claude's adapter always sets both.
  //
  // Advisory only. The provider's window reaches the throttle through the injected
  // `RateLimitReporter`, never through this stream: the backend reports it between turns and
  // during spontaneous continuations, i.e. exactly when no turn is in flight to carry it (see the
  // reporting comment in `claude/turn-machine.ts`). Quota observations take the same path, which is
  // why this union has no `quota` kind.
  | { type: 'rate_limit'; provider?: string; mode?: string; raw: unknown }
  | {
      type: 'cost_record'; provider: string; model: string;
      /** The route the spend is filed under when it is not the run's own (a nested child's). */
      connection?: string;
      /** Legacy backend-specific input metric retained for compatibility. */
      tokens_in: number | null; tokens_out: number | null;
      /** Exact prompt total when the backend reports every input category. */
      prompt_tokens?: number | null; cached_tokens?: number | null;
      input_tokens: number | null; output_tokens: number | null;
      cache_read_tokens: number | null; cache_creation_tokens: number | null;
      provider_requests: number | null; cost_usd: number | null;
    }
  | { type: 'turn_progress'; numTurns: number }
  | { type: 'foreground_result'; result: AgentResult }
  | { type: 'background_result'; result: AgentResult }
  // The run's own background watchdog gave up waiting. `grace` = finished-but-unnotified work
  // never produced its notification (the backend does not always send one), so the run finalizes.
  // `max-wait` = still-running work passed the cap (a tunnel, a monitor); the run stays in the
  // background phase and keeps listening, but stops holding anything open on its behalf.
  | { type: 'background_timeout'; reason: 'grace' | 'max-wait' }
  | { type: 'error'; message: string; fatal: boolean };

/** Compile-time guard: a future `NormalizedEvent` member makes `toRunEvent` fail to typecheck
 *  instead of silently falling through. */
function unhandled(event: never): never {
  throw new Error(`Unhandled NormalizedEvent: ${JSON.stringify(event)}`);
}

/**
 * `NormalizedEvent.turn_complete` is the stream's terminal marker and carries only the turn count
 * and cost; the authoritative `AgentResult` is the engine run's `EngineRun.result`, folded with the
 * background phase into `EngineRun.settled`. `RunEvent`'s result kinds are typed to carry a full
 * `AgentResult` (plan §3.3), so the fields the marker cannot supply degrade to their absent values.
 * A consumer must prefer the resolved run result when it needs an authoritative one.
 */
function resultFromTurnComplete(
  event: Extract<NormalizedEvent, { type: 'turn_complete' }>,
): AgentResult {
  return {
    sessionId: null,
    total_cost_usd: event.totalCostUsd,
    num_turns: event.numTurns,
    rateLimited: false,
    rateLimitMessage: null,
    planFilePath: null,
    enteredPlanMode: false,
    exitedPlanMode: false,
    finalOutput: null,
  };
}

/** Total translation of the current `NormalizedEvent` union into a phased `RunEvent`. */
export function toRunEvent(event: NormalizedEvent, phase: RunPhase): RunEvent {
  switch (event.type) {
    case 'session_started':
      return {
        type: 'engine_started',
        backendSessionId: event.sessionId,
        ...(event.sessionFile !== undefined ? { sessionFile: event.sessionFile } : {}),
      };
    case 'assistant_text':
      return { ...event, phase };
    case 'assistant_thinking':
    case 'assistant_thinking_delta':
    case 'assistant_delta':
      return { ...event, phase };
    case 'tool_use':
      return { ...event, phase };
    case 'tool_result':
      return { ...event, phase };
    case 'todo_update':
      return { ...event, phase };
    case 'ask_user_question':
      return {
        type: 'dialog_request',
        dialogId: event.toolUseId,
        kind: 'ask_user',
        payload: event.questions,
      };
    case 'plan_written':
      return { ...event, phase };
    case 'context_compacted':
      return { ...event, phase };
    case 'model_fallback':
    case 'api_retry':
      return { ...event, phase };
    case 'context_usage':
      return { ...event, phase };
    case 'rate_limit':
      return { type: 'rate_limit', raw: event.raw };
    case 'cost_record':
      return { ...event };
    case 'turn_progress':
      return { ...event };
    case 'turn_complete':
      return phase === 'background'
        ? { type: 'background_result', result: resultFromTurnComplete(event) }
        : { type: 'foreground_result', result: resultFromTurnComplete(event) };
    case 'subagent_activity':
      return { ...event, phase };
    case 'subagent_end':
      return { ...event, phase };
    case 'error':
      return { ...event };
    default:
      return unhandled(event);
  }
}

/**
 * A FIFO queue of `RunEvent`s backing an `EngineRun.events` iterable. An engine hands its events to
 * `push`; the run's consumer pulls them through `next`. `close` resolves every pending waiter with
 * `done`, so a cancelled or finished run ends its async iteration deterministically.
 *
 * Backends feed this from different sources (PI from its turn stream, Claude from the turn
 * callbacks plus the terminal phase), so queue semantics live here rather than in either engine.
 * Extracted from `pi/engine.ts`.
 */
export class RunEventQueue {
  private readonly pending: RunEvent[] = [];
  private readonly waiters: ((result: IteratorResult<RunEvent>) => void)[] = [];
  private closed = false;

  push(event: RunEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.pending.push(event);
  }

  next(): Promise<IteratorResult<RunEvent>> {
    const buffered = this.pending.shift();
    if (buffered) return Promise.resolve({ value: buffered, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
}
