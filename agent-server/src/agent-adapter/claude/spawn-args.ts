import { createHash } from 'crypto';
import {
  ALWAYS_STRIP_TOOLS,
  DEFAULT_TOOLS,
  EMPTY_MCP_CONFIG,
  MCP_CONFIG,
  INTERACTION_BRIDGE_TOOLS,
  subagentBridgeTools,
  INTERACTION_STRIP_TOOLS,
} from './defaults.js';
import { getSettings } from '@core/settings.js';
import { CLAUDE_CONFIG_HOME } from '@core/paths.js';
import { CLEAN_RUN_ENV } from '@core/workspace.js';
import { materializeMcpToolAllowlistConfigs } from '@core/config-generator.js';
import { MCP_INFRASTRUCTURE_TIMEOUT_MS } from '@core/mcp-timeout.js';
import { SUBAGENT_TOOLS } from '@core/mcp-tool-gate.js';
import {
  encodeSubagentModels, piModelOptions, type SubagentModelOption,
} from '@core/agents/subagent/catalog.js';
import { anthropicModelDiscovery, anthropicModelIds } from '@core/anthropic-model-discovery.js';
import { ANTHROPIC_MODELS } from '@core/anthropic-models.js';
import type { McpBundleName } from '@core/mcp-bundles.js';
import type { CortexContextEnv, McpComposition } from '../types.js';
import { piProviderDiscovery } from '../pi/discovery.js';
import { buildHooksSettings, withQuotaStopHook } from './hooks-builder.js';

export interface ClaudeSpawnOptions {
  tools: string | null;
  systemPrompt?: string | null;
  appendSystemPrompt?: string | null;
  model?: string | null;
  claudeAgent?: string | null;
  pluginDirs?: string[] | null;
  outputStyle?: string | null;
  needsResume: boolean;
  sessionId: string;
  /** Declared MCP privilege surface. Defaults to the ordinary direct surface. */
  mcpComposition?: McpComposition;
  /** Concrete MCP files supplied by a frozen one-shot run configuration. */
  mcpConfigPaths?: string[] | null;
  /** Canonical per-tool MCP allowlist. */
  mcpToolAllowlist?: string[] | null;
  /** Supplemental Claude MCP config written from portable runtime servers. */
  supplementalMcpConfigPath?: string | null;
  /** Omit all configured ambient hooks. */
  disableHooks?: boolean;
  /** Carry the quota-stop PostToolUse hook (every Cortex spawn except a pinned trial). */
  quotaStop?: boolean;
  /** Drop the CLI's whole skill layer (`--disable-slash-commands`). This is the only lever that
   *  reaches the skills Cortex never supplied — user-level plugins and skills in Cortex's Claude
   *  config dir, and the CLI's built-ins — since `--plugin-dir` only ever adds Cortex's own. */
  disableSkills?: boolean;
  /** Setting files the CLI may load (`--setting-sources`). Absent keeps its default set; an empty
   *  array is passed as an empty value, which the CLI accepts as "load none". */
  settingSources?: string[];
  /** Keep git out of the system prompt (`includeGitInstructions: false`): a clean run's workspace
   *  sits inside whatever repository holds it, and that repository's status and recent commits
   *  are context the run must not see. */
  omitGitContext?: boolean;
  /** Explicit partial-message policy; absent reads the daemon setting. */
  streamDeltas?: boolean;
  /** Select Slack tools in the bundled server for Slack-originated direct sessions. */
  loadSlackMcp?: boolean;
  /** Select Feishu tools in the bundled server for Feishu-originated direct sessions. */
  loadFeishuMcp?: boolean;
  /** Select Web tools in the bundled server for Web-originated direct sessions. */
  loadWebMcp?: boolean;
  /** Selected thinking level → `--effort <level>`
   *  (low/medium/high/xhigh/max). Absent → no flag. */
  thinking?: string | null;
  /** True for conversation turns (not subagents or the onNew pre-close turn). Such
   *  sessions additionally get the cortex-interaction-bridge MCP tools
   *  (cortex_plan_enter/exit, cortex_ask_user) because the native EnterPlanMode/ExitPlanMode/
   *  AskUserQuestion are filtered out by headless `-p`. Non-direct compositions and team workers
   *  never get them. */
  isUserInitiated?: boolean;
  /** Team lead (team mode): a direct session additionally gets the cortex-workers tools. */
  teamLead?: boolean;
  /** Team worker (team mode): a direct session gets `report_to_lead` instead of the interaction
   *  tools; its questions and plans go to the lead in reports. */
  teamWorker?: boolean;
}

/** Token-level assistant streaming gate, read for each spawn argument build. */
export function isStreamDeltasEnabled(): boolean {
  return getSettings().streamDeltas;
}

const MCP_CONFIGS: Record<McpComposition, readonly string[]> = {
  direct: [MCP_CONFIG],
  none: [EMPTY_MCP_CONFIG],
};

function resolveMcpConfigs(
  options: ClaudeSpawnOptions,
  composition: McpComposition,
): string[] {
  const configs = options.mcpConfigPaths
    ? [...options.mcpConfigPaths]
    : [...MCP_CONFIGS[composition]];
  if (options.supplementalMcpConfigPath && composition === 'direct') {
    configs.push(options.supplementalMcpConfigPath);
  }
  const bundles = resolveClaudeMcpBundles(options);
  // Only an explicitly declared allowlist materializes a gated config (subagents). A direct session
  // declares none and therefore registers its bundles whole — deliberate since DR-0037 v4: no tool
  // in the direct surface is hidden per session, so nothing here has to depend on config *content*.
  const allowlist = options.mcpToolAllowlist ?? undefined;
  return materializeMcpToolAllowlistConfigs(configs, allowlist, undefined, bundles);
}

/** Print mode uses NDJSON stdio and replay echoes as queued-message delivery acknowledgements. */
function printModeArgs(options: ClaudeSpawnOptions): string[] {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--replay-user-messages',
  ];
  if (options.streamDeltas ?? isStreamDeltasEnabled()) {
    args.push('--include-partial-messages');
  }
  if (getSettings().showThinking) args.push('--thinking-display', 'summarized');
  return args;
}

export function resolveClaudeMcpBundles(options: ClaudeSpawnOptions): McpBundleName[] {
  const composition = options.mcpComposition ?? 'direct';
  if (composition === 'none') return [];
  const bundles: McpBundleName[] = ['cortex-core', 'cortex-ext'];
  if (options.isUserInitiated && !options.teamWorker) {
    bundles.push('cortex-interaction-bridge');
  }
  if (options.teamLead) bundles.push('cortex-workers');
  if (options.teamWorker) bundles.push('cortex-worker-report');
  if (options.loadSlackMcp) bundles.push('cortex-slack');
  if (options.loadFeishuMcp) bundles.push('cortex-feishu');
  if (options.loadWebMcp) bundles.push('cortex-web');
  return bundles;
}

/**
 * The MCP delegation tools, appended only when this spawn can actually call them.
 *
 * The gate is the spawn's own allowlist, which is how a subagent child stays a leaf: it runs with
 * `withoutSubagentTools(...)`, so the names are absent and nothing is appended. A caller with no
 * allowlist of its own gets them whenever the core bundle is loaded, which is every composition
 * except `none`.
 */
function subagentTools(options: ClaudeSpawnOptions): string[] {
  if ((options.mcpComposition ?? 'direct') === 'none') return [];
  // Null and undefined both mean "no allowlist of my own" — callers spell it either way.
  const allowlist = options.mcpToolAllowlist ?? undefined;
  const allowed = allowlist === undefined
    ? resolveClaudeMcpBundles(options).includes('cortex-core')
    : SUBAGENT_TOOLS.every(name => allowlist.includes(name));
  return allowed ? subagentBridgeTools() : [];
}

/**
 * The exact `--tools` list, after both native-for-MCP substitutions.
 *
 * `Agent` is dropped unconditionally and replaced by the MCP `agent` tool (see
 * {@link ALWAYS_STRIP_TOOLS}). The three native interaction tools are dropped only where Cortex
 * mediates approvals through the bridge — `bridge` false (a non-user-initiated or non-direct
 * session) means "keep the natives, add nothing back".
 *
 * Note what this list does NOT do: it cannot hide an MCP tool. `--tools` filters the built-in set
 * only, so naming MCP tools here is a declaration of intent the CLI does not enforce. Anything that
 * must be denied per session is denied at the MCP layer (`CORTEX_MCP_TOOL_ALLOWLIST`) or by the
 * tool's own validation.
 */
function resolveEffectiveTools(options: ClaudeSpawnOptions, bridge: boolean): string {
  const kept = (options.tools || DEFAULT_TOOLS).split(',')
    .map(tool => tool.trim())
    .filter(tool => tool
      && !ALWAYS_STRIP_TOOLS.has(tool)
      && !(bridge && INTERACTION_STRIP_TOOLS.has(tool)));
  const appended = [
    ...(bridge ? INTERACTION_BRIDGE_TOOLS : []),
    ...subagentTools(options),
  ];
  return [...new Set([...kept, ...appended])].join(',');
}

function appendCoreArgs(
  args: string[],
  configs: string[],
  composition: McpComposition,
  tools: string,
): void {
  args.push(
    '--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions',
    '--mcp-config', ...configs,
  );
  if (composition === 'none') args.push('--strict-mcp-config');
  args.push('--tools', tools);
}

function appendTruthyOptions(
  args: string[],
  options: ReadonlyArray<readonly [string, string | null | undefined]>,
): void {
  for (const [flag, value] of options) {
    if (value) args.push(flag, value);
  }
}

/** Thinking precedes extra options so an explicit extra --effort remains last-wins. */
function appendPromptOptions(args: string[], options: ClaudeSpawnOptions): void {
  appendTruthyOptions(args, [
    ['--system-prompt', options.systemPrompt],
    ['--append-system-prompt', options.appendSystemPrompt],
    ['--model', options.model],
    ['--effort', options.thinking],
    ['--agent', options.claudeAgent],
  ]);
}

function appendRepeatedOption(
  args: string[],
  flag: string,
  values: readonly string[] | null | undefined,
): void {
  for (const value of values ?? []) args.push(flag, value);
}

/** The two levers that narrow what the CLI loads on its own behalf. `--setting-sources` takes the
 *  list verbatim, so an empty array spells the empty value the CLI reads as "load none" — that is
 *  what keeps a user's `enabledPlugins` and ambient hooks out of a minimal-surface session. */
function appendEnvironmentOptions(args: string[], options: ClaudeSpawnOptions): void {
  if (options.disableSkills) args.push('--disable-slash-commands');
  if (options.settingSources) args.push('--setting-sources', options.settingSources.join(','));
}

function buildClaudeSettings(
  options: ClaudeSpawnOptions,
  effectiveTools: string,
): Record<string, any> {
  const hooks = options.disableHooks ? {} : buildHooksSettings(effectiveTools);
  const settings: Record<string, any> = { hooks: options.quotaStop ? withQuotaStopHook(hooks) : hooks };
  if (options.outputStyle) settings.outputStyle = options.outputStyle;
  if (options.omitGitContext) settings.includeGitInstructions = false;
  return settings;
}

function appendSessionIdentity(args: string[], options: ClaudeSpawnOptions): void {
  if (options.needsResume) args.push('--resume', options.sessionId);
  else args.push('--session-id', options.sessionId);
}

export function buildSpawnArgs(options: ClaudeSpawnOptions): string[] {
  const composition = options.mcpComposition ?? 'direct';
  const isDirect = composition === 'direct';
  const wantsInteractionBridge = isDirect && !!options.isUserInitiated;
  const configs = resolveMcpConfigs(options, composition);
  const args = printModeArgs(options);
  const tools = resolveEffectiveTools(options, wantsInteractionBridge);
  appendCoreArgs(args, configs, composition, tools);
  appendPromptOptions(args, options);
  appendRepeatedOption(args, '--plugin-dir', options.pluginDirs);
  appendEnvironmentOptions(args, options);
  args.push('--settings', JSON.stringify(buildClaudeSettings(options, tools)));
  appendSessionIdentity(args, options);
  return args;
}

/** Ambient Cortex context keys re-derived on every spawn, so a stale parent value can never leak
 *  in. CORTEX_EXECUTION_ID is deliberately absent: it is set from context but never reset. */
const CORTEX_CONTEXT_RESET_KEYS = [
  'CORTEX_PROFILE', 'CORTEX_MODE', 'CORTEX_PROJECT', 'CORTEX_SESSION_NAME', // Never inherit retired keys.
  'CORTEX_BACKEND', 'CORTEX_MODEL', 'CORTEX_PROVIDER', 'CORTEX_THINKING', 'CORTEX_CONNECTION',
  CLEAN_RUN_ENV,
] as const;

function setIfPresent(env: NodeJS.ProcessEnv, key: string, value?: string | null): void {
  if (value) env[key] = value;
}

/** Startup-latency trims — kill network round-trips and first-run/IDE checks that Claude performs
 *  at launch but Cortex never benefits from (headless tmux/-p, plugin-loaded skills, no IDE). These
 *  only remove non-essential startup work; none change model behavior or disable experiment gates
 *  (we deliberately do NOT set DISABLE_TELEMETRY / NONESSENTIAL_TRAFFIC, which would). Must be set
 *  AFTER the CLAUDE_CODE* strip loop. See code.claude.com/docs/en/env-vars. */
function applyClaudeStartupEnv(env: NodeJS.ProcessEnv): void {
  env.MCP_TOOL_TIMEOUT = String(MCP_INFRASTRUCTURE_TIMEOUT_MS);
  // Two different clocks, and the second one is the one that used to fire: MCP_TOOL_TIMEOUT bounds
  // a call in total, while the idle timer bounds how long a call may go SILENT. Its 1800s default
  // landed under our own 30-minute foreground deadline, so a delegating turn had its `agent` call
  // aborted out from under it and the child was left with no waiter. Both now share the one
  // infrastructure deadline.
  env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = String(MCP_INFRASTRUCTURE_TIMEOUT_MS);
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.DISABLE_AUTOUPDATER = '1';                                  // no npm registry update check at launch
  env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL = '1'; // skip first-run marketplace install
  env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = '1';                    // no IDE extension auto-install
  env.CLAUDE_CODE_AUTO_CONNECT_IDE = 'false';                     // no IDE auto-connect probe
  env.CLAUDE_CODE_DISABLE_POLICY_SKILLS = '1';                    // skip system managed-skills dir (Cortex uses pluginDirs)
  env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';                   // no title updates; also skips the title-gen Haiku call in -p
}

/** Native owns selection and PATH; explicit Claude settings still take precedence. */
function applySelectedWindowsBash(env: NodeJS.ProcessEnv): void {
  if (process.platform !== 'win32') return;
  const bashPath = env.CLAUDE_CODE_GIT_BASH_PATH ?? env.CORTEX_GIT_BASH_PATH;
  if (bashPath !== undefined) env.CLAUDE_CODE_GIT_BASH_PATH = bashPath;
}

/** Drops inherited CLAUDE_CODE* controls except Windows Bash selection. Only an ambient OAuth
 *  token is re-admitted, and never for a pinned trial environment. */
function resetClaudeCodeEnv(env: NodeJS.ProcessEnv, admitAmbientOauth: boolean): void {
  const oauthToken = admitAmbientOauth ? env.CLAUDE_CODE_OAUTH_TOKEN : undefined;
  delete env.CLAUDECODE;
  for (const key of Object.keys(env)) {
    const keepBash = process.platform === 'win32' && key === 'CLAUDE_CODE_GIT_BASH_PATH';
    if (key.startsWith('CLAUDE_CODE') && !keepBash) delete env[key];
  }
  if (oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  applySelectedWindowsBash(env);
  applyClaudeStartupEnv(env);
}

/** Chat-surface routing. A pinned trial keeps its exact environment and gets no host tokens. */
function applyChannelEnv(env: NodeJS.ProcessEnv, channel: string, pinned: boolean): void {
  if (pinned) return;
  env.SLACK_CHANNEL = channel;
  env.FEISHU_CHANNEL = channel;
  env.SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
}

/** Per-spawn route environment sets, then `unsetEnv`
 *  deletes. Deletion is a separate channel because a value can never mean "absent" — the empty
 *  string is a legal value elsewhere in the spawn path. */
function applyEnvOverrides(
  env: NodeJS.ProcessEnv,
  routeEnv?: Record<string, string>,
  unsetEnv?: string[],
): void {
  for (const [key, value] of Object.entries(routeEnv ?? {})) env[key] = value;
  for (const key of unsetEnv ?? []) delete env[key];
}

/** Env keys that carry a credential. Their values only ever leave this module as a digest. */
const ROUTE_CREDENTIAL_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

/** The three per-spawn channels that decide where a child sends its requests and with which
 *  credential: the dedicated base-URL field, the env overrides, and the env deletions. */
export interface ClaudeRouteInputs {
  anthropicBaseUrl?: string;
  routeEnv?: Record<string, string>;
  unsetEnv?: string[];
  /** The connection the route was resolved for, and an account's own config dir. Two accounts
   *  differ in nothing else: neither carries a credential variable. */
  connection?: string;
  configDir?: string;
}

/** 8 hex of sha256: enough to tell two credentials apart, not enough to walk back to either. A
 *  pooled session outlives the turn that created it, so the raw value must never enter a
 *  comparison struct — that struct is exactly what ends up in a debug dump. */
function credentialFingerprint(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 8)}`;
}

/** What the child ends up with for `key`, in the order {@link buildClaudeEnv} applies: the
 *  dedicated field is the base, `routeEnv` overrides it, `unsetEnv` deletes it.
 *  `null` = deleted, `undefined` = inherited from the daemon env. */
function routeEnvValue(
  key: string,
  route: ClaudeRouteInputs,
  base?: string,
): string | null | undefined {
  if (route.unsetEnv?.includes(key)) return null;
  return route.routeEnv?.[key] ?? base;
}

/** `deleted` and `inherited` stay distinct on purpose: one pins the child to no credential at
 *  all, the other leaves it to whatever the daemon env happens to hold at spawn time. */
function routeToken(value: string | null | undefined, render: (v: string) => string): string {
  if (value === null) return 'deleted';
  if (value === undefined) return 'inherited';
  return render(value);
}

/** Identity of the route this spawn would take: the endpoint verbatim (not a secret, and worth
 *  reading when a pool mismatch is investigated) plus one digest per credential. Session pools
 *  compare it so a mode switch can never hand a caller a live process that is still pointed at
 *  the previous endpoint or still holding the previous account's key (K-053). */
export function claudeRouteIdentity(route: ClaudeRouteInputs): string {
  const endpoint = routeToken(
    // setIfPresent skips a falsy field, so an empty base URL means "no base URL", not "empty".
    routeEnvValue('ANTHROPIC_BASE_URL', route, route.anthropicBaseUrl || undefined),
    (value) => `url:${value}`,
  );
  const credentials = ROUTE_CREDENTIAL_KEYS.map(
    (key) => `${key}=${routeToken(routeEnvValue(key, route), credentialFingerprint)}`,
  );
  // Appended only when set, so a route that names neither keeps its existing identity.
  const account = [
    ...(route.connection ? [`connection:${route.connection}`] : []),
    ...(route.configDir ? [`config:${route.configDir}`] : []),
  ];
  return [endpoint, ...credentials, ...account].join(' ');
}

function cortexContextEnv(context?: CortexContextEnv): Record<string, string | null | undefined> {
  return {
    CORTEX_BACKEND: 'claude',
    CORTEX_MODEL: context?.selection?.model,
    CORTEX_PROVIDER: context?.selection?.provider,
    CORTEX_THINKING: context?.selection?.thinking,
    CORTEX_CONNECTION: context?.selection?.connection,
    CORTEX_PROJECT: context?.project,
    CORTEX_EXECUTION_ID: context?.executionId,
    [CLEAN_RUN_ENV]: context?.clean ? '1' : undefined,
  };
}

/** Authoritative last word on the Cortex context keys: a child can neither inherit a stale value
 *  nor forge one through routeEnv/unsetEnv. */
function applyCortexContextEnv(env: NodeJS.ProcessEnv, context?: CortexContextEnv): void {
  for (const key of CORTEX_CONTEXT_RESET_KEYS) delete env[key];
  for (const [key, value] of Object.entries(cortexContextEnv(context))) setIfPresent(env, key, value);
}

/** Caps the PI catalog handed to the sidecar so a pathological provider list cannot bloat the
 *  child environment. */
const MAX_SUBAGENT_PI_MODELS = 64;
/** The same bound on the Anthropic side: an env var, not a manifest. */
const MAX_SUBAGENT_CLAUDE_MODELS = 64;

/** What only a host spawn gets; a pinned trial keeps its exact environment. The route's config dir
 *  (an account's own, else Cortex's) replaces any inherited CLAUDE_CONFIG_DIR, and Cortex's context
 *  cap reaches the CLI as its own window override, which beats every settings file. */
function applyHostClaudeEnv(env: NodeJS.ProcessEnv, configDir?: string): void {
  env.CLAUDE_CONFIG_DIR = configDir ?? CLAUDE_CONFIG_HOME;
  const cap = getSettings().maxContextTokens;
  if (cap !== null) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(cap);
}

/** The models a subagent may be pointed at, as the sidecar lists them. */
export interface SubagentModelSource {
  pi: Array<{ provider: string; id: string }>;
  /** Claude model ids; null when the host has no list of its own and the sidecar's shipped table
   *  stands. An empty list means none. */
  claude: string[] | null;
}

/** Until the host wires its model catalog: the discovery caches alone, peeked, never refreshed. */
function discoveryModelSource(): SubagentModelSource {
  const discovered = anthropicModelDiscovery.get();
  return {
    pi: piProviderDiscovery.peekModels().map((model) => ({ provider: model.provider, id: model.model })),
    claude: discovered.length > 0 ? anthropicModelIds(discovered) : null,
  };
}

let subagentModelSource: () => SubagentModelSource = discoveryModelSource;

/** Point the subagent model lists at the host's model catalog (see domain/runs/adapters). */
export function setSubagentModelSource(source: () => SubagentModelSource): void {
  subagentModelSource = source;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** The provider/model catalogs the MCP sidecar offers subagents, read from the daemon's caches.
 *  Shared by Claude spawns and the injected PI session snapshot getter. */
export function subagentModelEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const source = subagentModelSource();
  // The MCP sidecar cannot scan PI itself, so the daemon hands it the pairs it already knows. An
  // empty list writes nothing, so such a spawn stays byte-identical to one without the variable.
  const piModels = piModelOptions(source.pi.slice(0, MAX_SUBAGENT_PI_MODELS));
  if (piModels.length > 0) env.CORTEX_SUBAGENT_PI_MODELS = encodeSubagentModels(piModels);
  // Same hand-off for the Anthropic side: the sidecar has no credential of its own. A list that is
  // just the shipped table writes nothing — the sidecar falls back to that table itself — while an
  // empty one is written as such, so the sidecar lists none rather than the whole table.
  if (source.claude && !sameIds(source.claude, ANTHROPIC_MODELS)) {
    const claudeModels = source.claude.slice(0, MAX_SUBAGENT_CLAUDE_MODELS)
      .map((id): SubagentModelOption => ({ backend: 'claude', id }));
    env.CORTEX_SUBAGENT_CLAUDE_MODELS = encodeSubagentModels(claudeModels);
  }
  return env;
}

function applySubagentModelEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(subagentModelEnv())) setIfPresent(env, key, value);
}

export function buildClaudeEnv(
  channel: string,
  sessionId: string,
  callbackSource?: string | null,
  scheduleTaskId?: string | null,
  anthropicBaseUrl?: string,
  routeEnv?: Record<string, string>,
  context?: CortexContextEnv,
  pinnedEnv?: NodeJS.ProcessEnv,
  unsetEnv?: string[],
  configDir?: string,
): NodeJS.ProcessEnv {
  // Allowlist-first for a pinned trial: the child starts from the exact trial environment and
  // inherits nothing from the host, so no denylist can leak a host credential or platform
  // surface into the trial (design §13 C5/C7).
  const env: NodeJS.ProcessEnv = pinnedEnv ? { ...pinnedEnv } : { ...process.env };
  resetClaudeCodeEnv(env, !pinnedEnv);
  applyChannelEnv(env, channel, !!pinnedEnv);
  // CORTEX_SESSION_ID is the stable Cortex tracking id (session-activity log routing + MCP context),
  // NOT the backend CLI's self-assigned session id. Falls back to the backend id when unset.
  env.CORTEX_SESSION_ID = context?.trackSessionId ?? sessionId;
  setIfPresent(env, 'CORTEX_CALLBACK_SOURCE', callbackSource);
  setIfPresent(env, 'CORTEX_SCHEDULE_TASK_ID', scheduleTaskId);
  setIfPresent(env, 'ANTHROPIC_BASE_URL', anthropicBaseUrl);
  if (!pinnedEnv) applyHostClaudeEnv(env, configDir);
  applySubagentModelEnv(env);
  applyEnvOverrides(env, routeEnv, unsetEnv);
  applyCortexContextEnv(env, context);
  return env;
}
