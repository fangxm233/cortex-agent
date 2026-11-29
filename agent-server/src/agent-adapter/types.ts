import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import type { NormalizedEvent, ToolUseSubagent } from './normalize/event-types.js';
import type { AwaitBackground } from './continuation-phase.js';
import type { RunEvent } from './run-events.js';
import type { AgentResult, ContextUsage, ToolResultImage } from '@core/types/agent-types.js';
import type { TranscriptPosition } from '@core/types/transcript-anchor.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';

// Re-exported so every `import { Backend } from '.../agent-adapter/types.js'` keeps working;
// the definition moved to core so `core/agents/*` can name a backend without importing up.
import type { Backend } from '@core/types/agent-types.js';
export type { Backend };
export type McpComposition = 'direct' | 'none';

/** One provider rate-limit window as the backend reported it. Declared structurally here rather
 *  than imported from `domain/costs`: the adapter's job ends at observing the window, and what a
 *  throttle *means* is the host's decision (D10). Shaped to match the throttle's own input. */
export interface RateLimitObservation {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  rateLimitLabel?: string;
  utilization?: number;
  isUsingOverage?: boolean;
  surpassedThreshold?: number;
  /** Every window's live reading, keyed by window type (`five_hour`, `seven_day`, …). */
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string } | undefined>;
}

/** Who the observation is attributed to — the provider and the connection the session used. */
export interface RateLimitOrigin {
  provider: string;
  displayName: string;
  mode?: string;
}

/** The host's throttle entry point, injected into an adapter at construction. Returns the
 *  submission promise so the caller can log a failure without owning the policy. */
export type RateLimitReporter = (
  info: RateLimitObservation,
  origin: RateLimitOrigin,
) => Promise<void>;

/** Why the host stops `route`'s automatic turns at their next tool boundary, or null while it does
 *  not. A turn a hook ended on such a route is reported as rate-limited. */
export type QuotaStopMessage = (route: string | undefined) => string | null;

/** Cortex execution context surfaced to child processes as CORTEX_* env vars. */
export interface CortexContextEnv {
  /** The actual selected attempt, not the request's original selection. */
  selection?: EngineSelection;
  project?: string | null;
  /** Stable Cortex tracking id (decoupled from the backend `sessionId`). Surfaced as
   *  CORTEX_SESSION_ID so session-activity logs + MCP context tools key on the stable UI-facing
   *  identity rather than the backend CLI's self-assigned id. Falls back to `sessionId` when unset. */
  trackSessionId?: string | null;
  /** Cortex execution record id, surfaced as CORTEX_EXECUTION_ID to subprocess env. */
  executionId?: string | null;
  /** A clean run, surfaced as CORTEX_CLEAN=1 so its Cortex tools add no Cortex context either. */
  clean?: boolean;
}

/**
 * Backend-neutral engine description (plan §3.3). Backend-private options travel in the
 * `backend` discriminated union rather than as flat passthrough fields. Optionality is
 * load-bearing: several readers branch on `undefined` specifically, so an absent field must
 * stay absent and `undefined` must never be normalised to `null`/`false`/`[]`.
 */
export interface EngineSpec {
  engineKey: string;
  cwd?: string;
  resume: { backendSessionId: string | null; resume: boolean; requireExisting?: boolean };
  model: { id?: string; provider?: string; thinking?: string; benchmarkMaxOutputTokens?: number };
  prompt: { system?: string; append?: string };
  tools: { canonical?: string[]; rawClaude?: string };
  plugins: { dirs?: string[]; skillDirs?: string[]; fingerprint?: string;
             /** Selected skills/MCP servers that failed to materialize; for the user, not the engine. */
             warnings?: string[] };
  mcp: { composition?: McpComposition; servers?: McpServerConfig[]; allowlist?: string[];
         configPaths?: string[] };
  env: { sets?: Record<string, string>; unsets?: string[]; pinned?: NodeJS.ProcessEnv;
         context?: CortexContextEnv };
  /** Where the engine sends its requests. `connection` names the Claude connection the route was
   *  resolved for (rate limits are filed under it); PI routes by provider and leaves it unset.
   *  `claudeConfigDir` is a Claude account's own config dir; absent, Cortex's own. */
  /** `piAgentDir`: a PI account's own agent dir; absent, the adapter's own. */
  route: { anthropicBaseUrl?: string; connection?: string; claudeConfigDir?: string; piAgentDir?: string };
  /** `disableSkills` covers the whole skill layer, including the user-level plugins and skills
   *  Cortex never passed in (`--plugin-dir` only ever added its own); `settingSources` narrows
   *  which setting files the backend may read at all. */
  flags: { disableHooks?: boolean; disableSkills?: boolean; settingSources?: string[];
           streamDeltas?: boolean; captureTranscripts?: boolean; isUserInitiated: boolean;
           /** Team lead: a direct session that also gets the `cortex-workers` tools. */
           teamLead?: boolean;
           /** Team worker: a direct session that gets the `cortex-worker-report` tool and not the
            *  interaction tools. */
           teamWorker?: boolean;
           /** Clean mode: `cwd` is the run's workspace, and the backend loads no context files
            *  (AGENTS.md and the like) from it or its ancestors. */
           clean?: boolean };
  context: { channel?: string; callbackSource?: string; scheduleTaskId?: string };
  backend:
    | { kind: 'claude'; claudeAgent?: string; outputStyle?: string }
    | { kind: 'pi' };
  process: { spawner?: AgentProcessSpawner; cliPath?: string };
}

export interface AgentUsageScope {
  provider?: string;
  mode?: string;
}

export function resolveMcpComposition(explicit: McpComposition | undefined): McpComposition {
  return explicit ?? 'direct';
}

/** Per-turn adapter port for the opening-input receipt, separate from injection acknowledgements. */
export type InputConsumedSink = (event: Extract<RunEvent, { type: 'input_consumed' }>) => void;

export interface UserMessage {
  text: string;
  attachments?: { mimeType: string; path: string; name?: string }[];
}

export interface McpStdioServerConfig {
  name: string;
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface McpRemoteServerConfig {
  name: string;
  type: 'streamable-http' | 'sse';
  url: string;
  headers: Record<string, string>;
}

/** Portable MCP server configuration carrying the full validated spawn-time runtime.
 *  @see DR-0008 §3.6 (MCP abstraction) and the portable plugin runtime resolver. */
export type McpServerConfig = McpStdioServerConfig | McpRemoteServerConfig;

export interface AgentProcessSupervision {
  started: Promise<{ pid: number; pgid: number }>;
  exited: Promise<{ code: number | null; signal: string | null }>;
  quiescent: Promise<void>;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  cancel(reason: 'cancel' | 'deadline'): void;
  dispose(): Promise<void>;
}

export interface SpawnedAgentProcess {
  process: ChildProcessWithoutNullStreams;
  supervision?: AgentProcessSupervision;
}

export type AgentProcessSpawner = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => SpawnedAgentProcess;

/** What re-invoked the model when a background turn was opened by finished background work:
 *  the summaries of the task notifications the CLI delivered. */
export interface BackgroundWake {
  summaries: string[];
}

/**
 * Where a BACKGROUND TURN reports itself: a turn the backend opened on its own, with no caller
 * awaiting it — a finished `run_in_background` task making the CLI re-invoke the model, or an
 * injected message the CLI consumed after the foreground result.
 *
 * A background turn is the same run, later, so this is a phase of the run and not a side channel:
 * `ContinuationPhase` installs it on the session and turns everything that arrives into `RunEvent`s
 * tagged `phase: 'background'`; the session never learns what happens next. Only Claude opens these
 * turns today (capability-gated), which is why the two members below follow the CLI's own lifecycle
 * (`onTurnOpen` when the CLI starts the turn, `onResult` when it ends).
 */
export interface BackgroundTurnSink {
  /** Optional: the continuation turn has opened (first assistant line arrived). The wait is over;
   *  holders pause their grace/max-wait watchdogs until `onResult` reports what remains. `wake` is
   *  set when finished background tasks opened the turn, and absent when an injected message did
   *  (that message already has its own transcript row). */
  onTurnOpen?: (wake?: BackgroundWake) => void;
  /** Assistant text from the continuation turn (append to the original reply). `subagent` is set
   *  only when a native subagent produced it (see ToolUseSubagent). */
  onAssistantText: (text: string, model?: string | null, subagent?: ToolUseSubagent) => void;
  onAssistantThinking?: (text: string, blockId?: string) => void;
  /** Optional tool_use trace from the continuation turn, preserving its correlation id and,
   *  when a native subagent made the call, its attribution. */
  onToolUse?: (name: string, input: any, toolUseId?: string, subagent?: ToolUseSubagent) => void;
  /** Optional full normalized tool result from the continuation turn, with subagent attribution
   *  when the result belongs to a native subagent's own call. */
  onToolResult?: (
    toolUseId: string, content: string, isError: boolean, subagent?: ToolUseSubagent,
    images?: ToolResultImage[],
  ) => void;
  /** Optional exact context snapshot from the spontaneous provider call. */
  onContextUsage?: (usage: ContextUsage) => void;
  /** Optional authoritative end-of-subagent signal, keyed by the spawning tool call. Reported from
   *  the backend's own task lifecycle rather than inferred from the main agent speaking again —
   *  the only way to seal a killed or failed background subagent, which produces no notification. */
  onSubagentEnd?: (parentToolUseId: string, status: 'completed' | 'failed' | 'killed') => void;
  /** Continuation turn's terminating result. `result.pendingBackgroundTasks` is the number
   *  of background tasks still running (0 ⇒ safe to seal the status as complete). */
  onResult: (result: AgentResult) => void;
}

/**
 * Lifecycle acknowledgement for mid-turn injected messages.
 *
 * A successful backend write only queues the message. `onDelivered` fires when the backend begins
 * consuming it; `onUndelivered` seals an accepted message that the backend later rejects or loses.
 * `foldedIntoTurn` tells orchestration whether the already tracked run will carry the reply (`true`)
 * or a spontaneous background turn must carry it (`false`).
 */
export interface InjectionAckSink {
  /** Fired once per injected message, when the backend reports having consumed it. `position` is
   *  where the message lands in the backend transcript, when the backend can tell. */
  onDelivered: (message: { text: string; foldedIntoTurn: boolean; position?: TranscriptPosition }) => void;
  /** Optional terminal edge for a message accepted by Cortex but never consumed by the backend. */
  onUndelivered?: (message: { text: string }) => void;
}

export interface AgentCompactUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

export interface AgentCompactResult {
  status: 'compacted' | 'not-needed';
  tokensBefore: number | null;
  estimatedTokensAfter: number | null;
  contextUsage: ContextUsage | null;
  usage: AgentCompactUsage | null;
}

/**
 * One engine-side run (plan §3.3): the event stream and the foreground result for a single
 * `EngineSession.run()` call.
 */
export interface EngineRun {
  /** The run's events. Does NOT close at the foreground result: a session that owes background
   *  work keeps emitting with `phase: 'background'` until it emits `phase: 'done'` (D1). */
  events: AsyncIterable<RunEvent>;
  /** The foreground turn's result: what the caller's foreground await gets. */
  result: Promise<AgentResult>;
  /**
   * The accumulated result of the WHOLE run — every chained continuation merged in — resolved when
   * the run ends. This is what a terminal tally (execution metrics, cost) must read.
   */
  settled: Promise<AgentResult>;
  cancel(): void;
}

/** Options for one `EngineSession.run()`. */
export interface EngineRunOptions {
  awaitBackground: AwaitBackground;
  /**
   * Tap for the backend's raw `NormalizedEvent`s, in the order the backend produced them — the
   * wire-level record a benchmark journal needs and the run's `RunEvent` stream cannot reconstruct.
   * Deliberately a host PORT (the adapter may not import the domain): the engine owns the point
   * where raw events exist, and whoever needs raw evidence registers here.
   */
  onNormalizedEvent?: (event: NormalizedEvent) => void;
}

/**
 * A live backend session (Claude subprocess / PI SDK session); plan §3.3. Implemented by
 * `pi/engine.ts` and `claude/engine.ts`; `domain/runs/engines.ts: SessionEngines` owns lifetime.
 */
export interface EngineSession {
  readonly backend: Backend;
  /** The pool's reuse test: a stable string derived from the spec this session was opened from.
   *  Produced by the BACKEND (`pi.specIdentity` / `claude.specIdentity`), whose identity covers the
   *  resolved env / MCP / args. */
  readonly identity: string;
  readonly backendSessionId: string | null;
  run(prompt: UserMessage, opts: EngineRunOptions): EngineRun;
  /**
   * Mid-turn injection. `accepted:false` means the backend cannot take it right now.
   *
   * `injectionId` is the CALLER's correlation id (the pending-injection ledger's record id) and is
   * carried on the eventual `injection_delivered` / `injection_rejected` event. Omitted, the engine
   * mints one.
   */
  steer(msg: UserMessage, injectionId?: string): { accepted: boolean; injectionId?: string };
  /**
   * Push an out-of-band event into the live run's stream: a hosted child (a Claude native subagent)
   * keeps producing rows after its parent turn closed, and they belong to the parent's transcript.
   * Returns false when no run of this session is consuming events.
   *
   * This is a producer INTO the one stream, not a bypass of it — which is why it lives on the
   * session that owns the stream rather than on a process handle.
   */
  ingestExternal(event: RunEvent): boolean;
  /** Answer an in-flight dialog (ask_user / plan approval / …). Replaces PI's
   *  `sendExtensionUiResponse`. Returns false when no such dialog is open. */
  respondToDialog(dialogId: string, payload: Record<string, unknown>): boolean;
  compact(): Promise<AgentCompactResult>;
  close(): Promise<void>;
  kill(): boolean;
}

/**
 * Stateless engine factory (plan §3.3). Implemented by `PIAdapter` and `ClaudeAdapter`. A backend's
 * provider-usage pull is not part of this contract: the usage service reads it off the adapter it
 * resolves (`getUsage`, PI only).
 */
export interface EngineAdapter {
  readonly backend: Backend;
  /** Pure construction: no pool, no registration, no side effects. The caller
   *  (`domain/runs/engines.ts: SessionEngines`) owns lifetime and reuse. */
  open(spec: EngineSpec): EngineSession;
}
