import type { AgentProcessSpawner, McpComposition, UserMessage } from '../../agent-adapter/types.js';
import type { AgentResult } from '@core/types/agent-types.js';
import type { ProductionBenchmarkEvidenceContext } from '@domain/benchmark/benchmark-types.js';
import type { EngineSelection } from '../agents/engine-selection.js';
import type { RunEvent } from './events.js';
import type { AgentSpec } from './spec-loader.js';

/** Re-exported so `@domain/runs/request.js` stays the one import for the request contract; the
 *  shape and its loaders live in spec-loader.ts. */
export type { AgentSpec, ToolSurface } from './spec-loader.js';

/** One completed run's outcome. Aliased (not redefined) so the whole stack shares `AgentResult`. */
export type RunResult = AgentResult;

/** A fully resolved run request. No callbacks, no `[key: string]: any` — observers carry output. */
export interface RunRequest {
  runId: string;
  session: {
    /** Stable Cortex tracking id (UI-facing); null when the run has no track identity
     *  (thread hook agents in insertAgent mode). */
    sessionId: string | null;
    /** Backend resume target (Claude `--resume` / PI `--session`); null for a fresh session. */
    backendSessionId: string | null;
    /** Deferred delivery must not silently create fresh history when its original transcript is missing. */
    requireExisting?: boolean;
    /** Pool key: session id, `thr:<id>:<slot>` or `<sessionId>::hook`. */
    engineKey: string;
    };
  selection: EngineSelection;
  /** The label of the login this selection stands in for: the conversation's own, when it has to be
   *  signed in again. The chat says so once. */
  standsInFor?: string | null;
  /** Benchmark-only output cap; ignored unless benchmark evidence is present and backend is PI. */
  benchmarkMaxOutputTokens?: number;
  spec: AgentSpec;
  /** Working directory the engine runs in. Omitted (undefined) means the server's own cwd, which
   *  is what every surface except a subagent child wants. Mirrors `EngineSpec.cwd` (plan §3.3). */
  cwd?: string | null;
  /** Fully assembled user message (prompt text + attachments). */
  prompt: UserMessage;
  context: {
    channel: string;
    project: string;
    trigger: string;
    /** The session that SPAWNED this run, for a run that is not a session of its own — today only
     *  an Agent-tool child (`trigger: 'subagent'`), whose `session.sessionId` stays null so the
     *  last-run resolvers keep ignoring it. Lands on the execution record as
     *  `session.ownerSessionId` and is read only by the session-totals roll-up. */
    ownerSessionId?: string | null;
    scheduleTaskId?: string | null;
    callbackSource?: string | null;
    executionKind: 'local' | 'scheduled';
    isUserInitiated: boolean;
    /** Trusted input origin for quota admission, independent of presentation/legacy user flags. */
    quotaPurpose?: 'human' | 'automatic';
    /** The session may lead a team (team mode): its engine also loads the worker tools. */
    teamLead?: boolean;
    /** The session is a team worker: its engine loads `report_to_lead` and not the interaction tools. */
    teamWorker?: boolean;
  };
  policy: {
    background: 'none' | 'hold';
    recordCost: boolean;
    hooks: boolean;
    streamDeltas?: boolean;
    loadRules: boolean;
    /** Whether the backend loads its skill layer. Absent keeps the backend's own default (every
     *  skill it can see); false is how an agent runs with none. */
    skills?: boolean;
    /** Which setting files the backend may load beyond what Cortex passes. Absent keeps its
     *  default; `[]` loads none. */
    settingSources?: string[];
    mcpComposition: McpComposition;
    mcpToolAllowlist?: string[];
    captureTranscripts: boolean;
    /** Clean mode: the run works in `cwd` as its workspace, without Cortex context — no rules, no
     *  hooks, no project context files — and its system prompt gains the workspace section.
     *  Built by `cleanRunPolicy`, never set alone. */
    clean?: boolean;
  };
  /** Present only on a production benchmark session's runs: the trial facts each attempt is
   *  frozen and journaled under. */
  benchmark?: {
    evidenceContext: ProductionBenchmarkEvidenceContext | null;
    identityDirective: string;
  };
  /**
   * How this run reaches its backend, when that is not simply "the installed CLI, this env".
   * A harness sets it to point the run at a scripted binary or a frozen environment; production
   * leaves it undefined. It lives here rather than under `benchmark` because it is the seam a
   * TEST drives a real run through — the benchmark journal never reads it.
   */
  isolation?: {
    /** Replaces `child_process.spawn` for the backend CLI. */
    spawner?: AgentProcessSpawner;
    /** An explicit CLI binary instead of the discovered one. */
    cliPath?: string;
    /** A frozen environment for the child, instead of inheriting the daemon's. */
    pinnedEnv?: NodeJS.ProcessEnv;
    /** Pre-written MCP config files instead of the generated ones. */
    mcpConfigPaths?: string[];
  };
}

/** A run event consumer. */
export interface RunObserver {
  onEvent(event: RunEvent): void | Promise<void>;
  onClose?(): void | Promise<void>;
}
