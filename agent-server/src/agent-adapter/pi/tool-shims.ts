import { Type } from '@sinclair/typebox';
import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent';
import * as path from 'node:path';
import type { CodexQuotaReading } from '@core/codex-quota.js';
import { ensurePIAgentRoles } from './agent-dir.js';
import { PI_AGENT_DIR } from './defaults.js';
import { PI_HOME_AGENT_DIR_ENV } from './session-options.js';
import { loadRoles } from '@core/agents/roles.js';
import {
  decodeHandedModels, decodeSubagentModels, hostModelOptions, roleOptionsFrom, type SubagentCatalog,
} from '@core/agents/subagent/catalog.js';
import { createChildSession, type ChildSessionFactory } from './child-session.js';
import type { SubagentNotice } from './event-parser.js';
import {
  createMcpBridgeDeps, installMcpBridge, type OpenBundledMcpServer,
} from './mcp-bridge.js';
import type { StartBackgroundSubagent, StopBackgroundSubagent } from './background-subagent.js';
import type { CheckDelegatedModel } from '@core/agents/subagent/delegation-policy.js';
import { createQuotaProbe } from './quota-probe.js';
import { createQuotaStop, type QuotaStopCheck } from './quota-stop.js';
import { installImageFirst } from './image-first.js';
import {
  createSubagentStopTool, createSubagentTool,
  type RunForeignSubagent, type SubagentToolDeps, type SubagentUsageReport,
} from './subagent.js';
import { createWebFetchTool } from './web-fetch.js';
import { webSearchTool } from './web-search.js';
import { allowedToolLabels, hasNativeAgent } from './native-tool-policy.js';
import { installDescribedBash } from './bash-description.js';
import { bashOutputDir } from './bash-output-cap.js';
import type { AllowedPath } from '@core/allowed-paths.js';

export interface ToolShimHooks {
  /** Receives each event a subagent forwards for the parent's transcript. */
  onSubagentEvent?: (notice: SubagentNotice) => void;
  /** Reports provider quota read off a nested child's responses; set only for runs that report it. */
  onProviderQuota?: (reading: CodexQuotaReading) => void;
  /** The parent's quota stop, carried by children on the parent's own provider; see `childQuotaGuards`. */
  quotaStop?: QuotaStopCheck;
  /** Receives each finished nested PI child's spend, for the cost ledger. */
  onSubagentUsage?: (report: SubagentUsageReport) => void;
  /** Nested session factory for subagents; tests substitute a fake. */
  createChildSession?: ChildSessionFactory;
  /** Runs children whose backend is not `pi`. Supplied by the host (D10); absent ⇒ the `agent`
   *  tool refuses a cross-backend delegation instead of silently running it somewhere else. */
  runForeignSubagent?: RunForeignSubagent;
  /** Backgrounds a run through the daemon's registry. Supplied by the host (D10); absent ⇒ the
   *  tool reports `run_in_background` unavailable and `agent_stop` is not registered at all. */
  startBackgroundSubagent?: StartBackgroundSubagent;
  stopBackgroundSubagent?: StopBackgroundSubagent;
  /** Refuses a model the host's delegation policy does not admit; absent, any model may be named. */
  checkDelegatedModel?: CheckDelegatedModel;
  /** A session's current authorized paths, inherited by the children of a clean session. */
  sessionAllowedPaths?: (sessionId: string) => Promise<AllowedPath[]>;
  /** Builds the in-process Cortex bundle server, for this session and for the children it spawns. */
  openBundledMcpServer?: OpenBundledMcpServer;
}

const TodoWriteParameters = Type.Object({
  todos: Type.Array(
    Type.Object({
      content: Type.String({ description: 'Task description (imperative form).' }),
      status: Type.Union([
        Type.Literal('pending'),
        Type.Literal('in_progress'),
        Type.Literal('completed'),
      ]),
      activeForm: Type.String({
        description: 'Present-continuous form shown when the task is in progress.',
      }),
    }),
  ),
});

function registerTodoWrite(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'todo_write',
    label: 'TodoWrite',
    description:
      'Track a multi-step task with a session checklist.',
    parameters: TodoWriteParameters,
    async execute(_id, params) {
      const total = params.todos.length;
      const done = params.todos.filter((todo) => todo.status === 'completed').length;
      const inProgress = params.todos.filter((todo) => todo.status === 'in_progress').length;
      return {
        content: [{
          type: 'text',
          text: `Todos updated: ${total} total, ${done} completed, ${inProgress} in progress.`,
        }],
        details: undefined,
      };
    },
  });
}

/** Model descriptions use the host snapshot, not this session's execution registry. */
function sessionCatalog(env: NodeJS.ProcessEnv, deps: SubagentToolDeps): SubagentCatalog {
  const models = hostModelOptions({
    claudeModel: env.CORTEX_CLAUDE_MODEL,
    subagentClaudeModels: decodeHandedModels(env.CORTEX_SUBAGENT_CLAUDE_MODELS),
    subagentPiModels: decodeSubagentModels(env.CORTEX_SUBAGENT_PI_MODELS),
  });
  try {
    deps.ensureRoles();
    return { roles: roleOptionsFrom(loadRoles(deps.rolesDir)), models };
  } catch {
    return { models };
  }
}

/** Subagents run with image-first requests, the Cortex MCP bridge and these shims, closed
 *  over the child's own env. Its subagent marker keeps the Agent tool out of the child, and its
 *  stripped scope keeps the child's bridge to the core bundle. Exported because a `pi` child
 *  delegated from a Claude parent is built by the daemon runner, outside any PI session. */
export function childExtensions(
  env: NodeJS.ProcessEnv,
  openBundledMcpServer?: OpenBundledMcpServer,
): InlineExtension[] {
  return [
    { name: 'cortex-image-first', factory: installImageFirst },
    {
      name: 'cortex-mcp-bridge',
      factory: (pi) => installMcpBridge(pi, createMcpBridgeDeps(env, [], openBundledMcpServer)),
    },
    {
      name: 'cortex-tool-shims',
      factory: (pi) => installToolShims(pi, env, { openBundledMcpServer }),
    },
    { name: 'cortex-described-bash', factory: (pi) => installDescribedBash(pi, bashOutputDir(env)) },
  ];
}

/**
 * The quota probe a nested child session runs with, or null when the child must not report.
 *
 * The host labels every reading with the provider *this run* was routed as (the adapter's
 * `quotaReporter`), so a child that reached a different provider would have its quota filed under
 * the parent's — throttling a provider that never produced the reading. A child's provider is only
 * known here when it inherited the session's model outright; the moment a role or task names a
 * model, PI's resolver picks the provider later and this side cannot prove they match. So the
 * probe goes on inheriting children only, and an overridden child simply reports nothing.
 *
 * One extension serves every child: PI hands each bound session its own `pi`, so a single factory
 * registers one listener per child rather than sharing state between them.
 */
function childQuotaProbe(
  hooks: ToolShimHooks,
): (sessionProvider: string | null, childProvider: string | null) => InlineExtension | null {
  if (!hooks.onProviderQuota) return () => null;
  const extension: InlineExtension = {
    name: 'cortex-quota-probe',
    factory: createQuotaProbe(hooks.onProviderQuota),
  };
  return (sessionProvider, childProvider) => (
    sessionProvider && childProvider === sessionProvider ? extension : null
  );
}

/** The quota extensions a child carries: the probe and the stop, on inheriting children only. A
 *  stopped child returns to its parent, whose own stop then ends the turn at its next boundary. */
function childQuotaGuards(
  hooks: ToolShimHooks,
): (sessionProvider: string | null, childProvider: string | null) => InlineExtension[] {
  const probe = childQuotaProbe(hooks);
  const stop: InlineExtension | null = hooks.quotaStop
    ? { name: 'cortex-quota-stop', factory: createQuotaStop(hooks.quotaStop) } : null;
  return (sessionProvider, childProvider) => {
    const inherits = !!sessionProvider && childProvider === sessionProvider;
    return [probe(sessionProvider, childProvider), inherits ? stop : null]
      .filter((extension): extension is InlineExtension => extension !== null);
  };
}

function registerRuntimeAgent(pi: ExtensionAPI, env: NodeJS.ProcessEnv, hooks: ToolShimHooks): void {
  const agentDir = env.PI_CODING_AGENT_DIR ?? PI_AGENT_DIR;
  const homeAgentDir = env[PI_HOME_AGENT_DIR_ENV];
  // The provider this session's own model is on, known once the session starts. A child that
  // inherited it is the only one whose quota readings can be filed under this run's provider.
  let sessionProvider: string | null = null;
  const quotaGuards = childQuotaGuards(hooks);
  const deps: SubagentToolDeps = {
    agentDir,
    ...(homeAgentDir ? { homeAgentDir, account: env.CORTEX_CONNECTION } : {}),
    ensureRoles: () => ensurePIAgentRoles({ legacyDir: path.join(agentDir, 'agents') }),
    createSession: hooks.createChildSession ?? createChildSession,
    // The child inherits this session's opener: it is the same daemon, hosting the same bundles.
    childExtensions: (childEnv, childProvider) => {
      const extensions = childExtensions(childEnv, hooks.openBundledMcpServer);
      return [...extensions, ...quotaGuards(sessionProvider, childProvider)];
    },
    parentEnv: env,
    onEvent: hooks.onSubagentEvent,
    onUsage: hooks.onSubagentUsage,
    runForeignSubagent: hooks.runForeignSubagent,
    startBackgroundSubagent: hooks.startBackgroundSubagent,
    stopBackgroundSubagent: hooks.stopBackgroundSubagent,
    checkModel: hooks.checkDelegatedModel,
    sessionAllowedPaths: hooks.sessionAllowedPaths,
  };
  pi.on('session_start', (_event, ctx) => {
    sessionProvider = ctx.model?.provider ?? null;
    pi.registerTool(createSubagentTool(deps, sessionCatalog(env, deps)));
    const stopTool = createSubagentStopTool(deps);
    if (stopTool) pi.registerTool(stopTool);
  });
}

/** Every shim this extension can register, by PI-native name and its Claude-native label. */
const SHIM_REGISTRATIONS: Array<[native: string, label: string, register: (pi: ExtensionAPI, env: NodeJS.ProcessEnv) => void]> = [
  ['web_fetch', 'WebFetch', (pi, env) => pi.registerTool(createWebFetchTool(bashOutputDir(env)))],
  ['web_search', 'WebSearch', pi => pi.registerTool(webSearchTool)],
  ['todo_write', 'TodoWrite', registerTodoWrite],
];

export function installToolShims(pi: ExtensionAPI, env: NodeJS.ProcessEnv, hooks: ToolShimHooks = {}): void {
  const allowed = allowedToolLabels(env);
  const includes = (label: string): boolean => allowed === null || allowed.has(label);
  if (hasNativeAgent(env)) registerRuntimeAgent(pi, env, hooks);
  for (const [, label, register] of SHIM_REGISTRATIONS) {
    if (includes(label)) register(pi, env);
  }
}
