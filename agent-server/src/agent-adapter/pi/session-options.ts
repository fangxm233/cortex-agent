import { resolveMcpComposition } from '../types.js';
import type { CortexContextEnv, EngineSpec, McpComposition, McpServerConfig } from '../types.js';
import { fromCanonical } from '@core/tool-names.js';
import { MCP_TOOL_ALLOWLIST_ENV } from '@core/mcp-tool-gate.js';
import { CLEAN_RUN_ENV } from '@core/workspace.js';

export const PI_MCP_COMPOSITION_ENV = 'CORTEX_PI_MCP_COMPOSITION';
export const PI_INTERACTION_BRIDGE_ENV = 'CORTEX_PI_INTERACTION_BRIDGE';
export const PI_TEAM_LEAD_ENV = 'CORTEX_PI_TEAM_LEAD';
export const PI_TEAM_WORKER_ENV = 'CORTEX_PI_TEAM_WORKER';
/** A clean session's workspace, read by the in-process `agent` tool: its children work there too. */
export const PI_CLEAN_WORKSPACE_ENV = 'CORTEX_PI_CLEAN_WORKSPACE';

/** Set on a session over an account's agent dir: the adapter's own agent dir, where a `pi` child
 *  on another provider runs, since the account signs in to its own provider only. */
export const PI_HOME_AGENT_DIR_ENV = 'CORTEX_PI_HOME_AGENT_DIR';

export interface PIEnvOptions {
  sessionId?: string | null;
  channel?: string | null;
  callbackSource?: string | null;
  scheduleTaskId?: string | null;
  routeEnv?: Record<string, string> | null;
  /** Keys deleted after the route environment merge (EngineSpec.env.unsets). */
  unsetEnv?: string[] | null;
  context?: CortexContextEnv;
  piAgentDir: string;
  /** The adapter's own agent dir, when the session runs over another (an account's). */
  piHomeAgentDir?: string;
  allowedTools?: string | null;
  /** Resolved MCP composition; the bridge derives its server set from it. */
  mcpComposition?: McpComposition;
  /** Canonical per-tool MCP allowlist inherited by built-in stdio servers. */
  mcpToolAllowlist?: string[] | null;
  /** Trusted marker enabling the shared interaction MCP bridge. */
  enableInteractionBridge?: boolean;
  /** Trusted marker loading the team-lead worker tools. */
  enableTeamLead?: boolean;
  /** Trusted marker loading the team worker's `report_to_lead`. */
  enableTeamWorker?: boolean;
  /** Explicit marker for the restricted PI subagent surface. */
  subagentMarker?: string | null;
  /** A clean session's workspace (its cwd). */
  cleanWorkspace?: string | null;
}

const RESET_CONTEXT_KEYS = [
  'SLACK_CHANNEL', 'FEISHU_CHANNEL',
  'CORTEX_SESSION_ID', 'CORTEX_PROFILE', 'CORTEX_MODE', // Strip retired context keys from inherited env.
  'CORTEX_BACKEND', 'CORTEX_MODEL', 'CORTEX_PROVIDER', 'CORTEX_THINKING', 'CORTEX_CONNECTION',
  'CORTEX_PROJECT', 'CORTEX_SESSION_NAME', 'CORTEX_EXECUTION_ID',
  'CORTEX_CALLBACK_SOURCE', 'CORTEX_SCHEDULE_TASK_ID',
  'CORTEX_CONFIG_IMMUTABLE', 'CORTEX_PRODUCTION_AUTH_FILE',
  'CORTEX_WEBHOOK_BENCHMARK_ONLY',
  'CORTEX_PI_ALLOWED_TOOLS', 'CORTEX_PI_SUBAGENT',
  PI_MCP_COMPOSITION_ENV, PI_INTERACTION_BRIDGE_ENV, PI_TEAM_LEAD_ENV, PI_TEAM_WORKER_ENV,
  PI_CLEAN_WORKSPACE_ENV, PI_HOME_AGENT_DIR_ENV, MCP_TOOL_ALLOWLIST_ENV, CLEAN_RUN_ENV,
] as const;

function setOptional(env: NodeJS.ProcessEnv, key: string, value: unknown): void {
  if (value !== undefined && value !== null && value !== '') env[key] = String(value);
}

function applyContext(env: NodeJS.ProcessEnv, options: PIEnvOptions): void {
  const context = options.context;
  setOptional(env, 'CORTEX_MODEL', context?.selection?.model);
  setOptional(env, 'CORTEX_PROVIDER', context?.selection?.provider);
  setOptional(env, 'CORTEX_THINKING', context?.selection?.thinking);
  setOptional(env, 'CORTEX_CONNECTION', context?.selection?.connection);
  setOptional(env, 'CORTEX_SESSION_ID', context?.trackSessionId ?? options.sessionId);
  setOptional(env, 'CORTEX_CALLBACK_SOURCE', options.callbackSource);
  setOptional(env, 'CORTEX_SCHEDULE_TASK_ID', options.scheduleTaskId);
  setOptional(env, 'CORTEX_PROJECT', context?.project);
  setOptional(env, 'CORTEX_EXECUTION_ID', context?.executionId);
  setOptional(env, CLEAN_RUN_ENV, context?.clean ? '1' : null);
}

/**
 * The session's CORTEX_* environment: the inherited env with every Cortex scope key reset, then
 * this spawn's own scope applied. The hook scripts and plugin MCP servers a session still forks
 * read their scope from it, and it doubles as part of the pooled-session identity.
 */
export function buildPiEnv(
  options: PIEnvOptions,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inheritedEnv, ...(options.routeEnv ?? {}) };
  for (const key of RESET_CONTEXT_KEYS) delete env[key];
  // After the merge: deletion is the only way to express "absent", since '' is a legal value here.
  for (const key of options.unsetEnv ?? []) delete env[key];
  env.PI_CODING_AGENT_DIR = options.piAgentDir;
  if (options.piHomeAgentDir && options.piHomeAgentDir !== options.piAgentDir) env[PI_HOME_AGENT_DIR_ENV] = options.piHomeAgentDir;
  env.CORTEX_BACKEND = 'pi';
  if (options.channel) {
    env.SLACK_CHANNEL = options.channel;
    env.FEISHU_CHANNEL = options.channel;
  }
  setOptional(env, 'CORTEX_PI_ALLOWED_TOOLS', options.allowedTools);
  setOptional(env, PI_MCP_COMPOSITION_ENV, options.mcpComposition);
  if (options.mcpToolAllowlist !== undefined && options.mcpToolAllowlist !== null) {
    env[MCP_TOOL_ALLOWLIST_ENV] = JSON.stringify(options.mcpToolAllowlist);
  }
  if (options.enableInteractionBridge === true) env[PI_INTERACTION_BRIDGE_ENV] = '1';
  if (options.enableTeamLead === true) env[PI_TEAM_LEAD_ENV] = '1';
  if (options.enableTeamWorker === true) env[PI_TEAM_WORKER_ENV] = '1';
  setOptional(env, 'CORTEX_PI_SUBAGENT', options.subagentMarker);
  setOptional(env, PI_CLEAN_WORKSPACE_ENV, options.cleanWorkspace);
  applyContext(env, options);
  return env;
}

/** Everything one in-process PI session is built from. Plain data so it can be compared. */
export interface PiSessionRequest {
  sessionKey: string;
  cwd: string;
  /** PI agent dir holding auth.json and models.json. */
  agentDir: string;
  sessionDir: string;
  /** Existing transcript to resume, or null to start a new one. Not part of the identity. */
  sessionPath: string | null;
  provider: string | null;
  /** Model id with any context-window suffix (`[1m]`) stripped. */
  model: string | null;
  /** Benchmark-only output cap, applied to this session's selected model, never models.json. */
  benchmarkMaxOutputTokens?: number;
  thinking: string | null;
  systemPrompt: string | null;
  appendSystemPrompt: string[];
  /** Skill roots passed to PI (portable plugin skills first, then legacy plugin dirs). */
  skillPaths: string[];
  disableHooks: boolean;
  /** Clean mode: PI loads no context files (AGENTS.md and the like) from the cwd or its ancestors. */
  noContextFiles?: boolean;
  /** Whether the run reports provider quota read off response headers. */
  reportsProviderQuota: boolean;
  /** Plugin MCP servers, already filtered by composition. Empty when none apply. */
  pluginMcpServers: McpServerConfig[];
  /**
   * The session's CORTEX_* environment. Both in-process MCP context and child processes (hook
   * scripts, plugin MCP servers, subagents) read scope from this snapshot, also used as the pool
   * identity.
   */
  env: NodeJS.ProcessEnv;
  streamDeltas: boolean;
}

export interface SessionRequestInputs {
  agentDir: string;
  /** The adapter's own agent dir; differs from `agentDir` for a session on an account. */
  homeAgentDir?: string;
  sessionDir: string;
  sessionPath: string | null;
  cwd: string;
  streamDeltas: boolean;
}

/** Strip a context-window suffix like "[1m]" (e.g. "deepseek-v4-flash[1m]" → "deepseek-v4-flash"). */
export function stripModelSuffix(model: string): string {
  return model.replace(/\[.*?\]$/, '');
}

function promptValues(value: string | string[] | undefined | null): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).filter((entry) => entry.length > 0);
}

/** Claude-native labels of the allowed tools, the form the tool shims gate on. */
function allowedToolLabels(spec: EngineSpec): string | undefined {
  const canonical = spec.tools.canonical && spec.tools.canonical.length > 0
    ? spec.tools.canonical.map((tool) => fromCanonical('claude', tool))
      .filter((name): name is string => !!name).join(',')
    : undefined;
  return spec.tools.rawClaude ?? canonical;
}

function subagentMarker(spec: EngineSpec): string | undefined {
  return spec.env.sets?.CORTEX_PI_SUBAGENT === '1' ? '1' : undefined;
}

/** Plugin MCP servers for this session; only the direct composition carries them. */
export function pluginMcpServers(
  spec: EngineSpec,
  composition: McpComposition,
): McpServerConfig[] {
  if (composition !== 'direct') return [];
  return [...(spec.mcp.servers ?? [])];
}

export function buildSessionRequest(
  spec: EngineSpec,
  inputs: SessionRequestInputs,
): PiSessionRequest {
  const composition = resolveMcpComposition(spec.mcp.composition);
  const marker = subagentMarker(spec);
  const env = buildPiEnv({
    sessionId: spec.resume.backendSessionId,
    channel: spec.context.channel,
    callbackSource: spec.context.callbackSource,
    scheduleTaskId: spec.context.scheduleTaskId,
    routeEnv: spec.env.sets,
    unsetEnv: spec.env.unsets,
    context: spec.env.context,
    piAgentDir: inputs.agentDir,
    piHomeAgentDir: inputs.homeAgentDir,
    allowedTools: allowedToolLabels(spec),
    mcpComposition: composition,
    mcpToolAllowlist: spec.mcp.allowlist,
    enableInteractionBridge: composition === 'direct'
      && spec.flags.isUserInitiated === true
      && spec.flags.teamWorker !== true
      && marker === undefined,
    enableTeamLead: composition === 'direct'
      && spec.flags.teamLead === true
      && marker === undefined,
    enableTeamWorker: composition === 'direct'
      && spec.flags.teamWorker === true
      && marker === undefined,
    subagentMarker: marker,
    cleanWorkspace: spec.flags.clean ? inputs.cwd : null,
  }, spec.env.pinned);
  return {
    sessionKey: spec.engineKey,
    cwd: inputs.cwd,
    agentDir: inputs.agentDir,
    sessionDir: inputs.sessionDir,
    sessionPath: inputs.sessionPath,
    provider: spec.model.provider ?? null,
    model: spec.model.id ? stripModelSuffix(spec.model.id) : null,
    benchmarkMaxOutputTokens: spec.model.benchmarkMaxOutputTokens,
    thinking: spec.model.thinking ?? null,
    systemPrompt: spec.prompt.system || null,
    appendSystemPrompt: promptValues(spec.prompt.append),
    // PI has no skill layer of its own to switch off: its skills are exactly the roots handed to
    // it here, so an agent that wants none gets none by handing it nothing.
    skillPaths: spec.flags.disableSkills
      ? []
      : [...(spec.plugins.skillDirs ?? []), ...(spec.plugins.dirs ?? [])],
    disableHooks: spec.flags.disableHooks === true,
    ...(spec.flags.clean ? { noContextFiles: true } : {}),
    reportsProviderQuota: true,
    pluginMcpServers: pluginMcpServers(spec, composition),
    env,
    streamDeltas: inputs.streamDeltas,
  };
}

/**
 * Per-run env that must NOT force a new session. A pooled session keeps the value from the turn
 * that started it — the same spawn-time snapshot the Claude adapter documents for its own pooled
 * sessions. Making the execution id part of the identity would defeat pooling outright.
 */
const IDENTITY_EXEMPT_ENV = new Set(['CORTEX_EXECUTION_ID']);

/**
 * The exact configuration a live PI session was created with, as a comparable string. Everything
 * in the request is part of it except the transcript path (a live session can be re-pointed at
 * another transcript) and the per-run env keys above.
 */
export function sessionIdentity(request: PiSessionRequest): string {
  const { sessionPath: _sessionPath, env, ...rest } = request;
  const identityEnv = Object.entries(env)
    .filter(([key]) => !IDENTITY_EXEMPT_ENV.has(key))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify({ ...rest, env: identityEnv });
}
