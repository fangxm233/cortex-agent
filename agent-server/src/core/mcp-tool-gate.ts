import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export const MCP_TOOL_ALLOWLIST_ENV = 'CORTEX_MCP_TOOL_ALLOWLIST';

export const MCP_TOOLS_BY_SERVER: Readonly<Record<string, readonly string[]>> = {
  'cortex-core': [
    'remote_bash', 'remote_read', 'remote_write', 'remote_edit',
    'remote_glob', 'remote_grep', 'current_time',
    'agent', 'agent_stop',
  ],
  'cortex-ext': [
    'cost_query', 'query_executions', 'cortex_context',
    'wait_create', 'wait_check', 'wait_cancel',
    'monitor_start', 'monitor_stop',
    'agenda_list', 'agenda_add', 'agenda_update', 'agenda_delete', 'agenda_import', 'agenda_export',
  ],
  'cortex-interaction-bridge': [
    'cortex_plan_enter', 'cortex_plan_exit',
    'cortex_ask_user',
  ],
  'cortex-slack': ['slack_send_file'],
  'cortex-feishu': ['feishu_send_file'],
  'cortex-web': ['send_file', 'send_view', 'send_decision', 'board_open'],
  'cortex-workers': ['worker_spawn', 'worker_send', 'worker_list', 'worker_stop'],
  'cortex-worker-report': ['report_to_lead'],
};

const ALL_MCP_TOOLS = new Set(Object.values(MCP_TOOLS_BY_SERVER).flat());

/** Tools an older release served. An allowlist written before their removal may still name them;
 *  they are dropped silently instead of being rejected as typos. */
export const RETIRED_MCP_TOOLS: ReadonlySet<string> = new Set([
  'cortex_schedule_add', 'cortex_schedule_list', 'cortex_schedule_get',
  'cortex_schedule_remove', 'cortex_schedule_pause', 'cortex_schedule_resume',
  'task_status', 'task_result', 'task_list', 'answer_subtask',
  'thread_abort', 'thread_split', 'thread_wait', 'ask_manager', 'thread_run',
  'cortex_commission_start', 'cortex_commission_submit',
  'board_close',
  'mark_routine', 'worker_answer',
]);

/**
 * The delegation tools. A subagent is a leaf: it never gets these, on either backend, which is what
 * makes the recursion guard structural rather than a depth counter (plan §6.1).
 */
export const SUBAGENT_TOOLS: readonly string[] = ['agent', 'agent_stop'];

/** A per-spawn allowlist a subagent child runs under: everything its bundles offer, minus
 *  delegation. The gate is fail-OPEN (see {@link parseMcpToolAllowlist}: absent env ⇒ everything
 *  registers), so exclusion can never be expressed by *withholding* an allowlist — when the caller
 *  has none of its own we synthesize one from the selected bundles' full surface. */
export function withoutSubagentTools(
  allowlist: readonly string[] | undefined,
  selectedBundles: readonly string[],
): string[] {
  const base = allowlist ?? selectedBundles.flatMap(bundle => MCP_TOOLS_BY_SERVER[bundle] ?? []);
  const drop = new Set(SUBAGENT_TOOLS);
  return canonicalizeMcpToolAllowlist(base.filter(name => !drop.has(name)));
}

type MutableMcpServer = {
  tool: (...args: any[]) => any;
  registerTool: (...args: any[]) => any;
};

export function canonicalizeMcpToolAllowlist(values: readonly string[]): string[] {
  return [...new Set(values)].filter(name => !RETIRED_MCP_TOOLS.has(name)).sort();
}

export function validateMcpToolAllowlist(
  allowlist: readonly string[], knownTools: ReadonlySet<string> = ALL_MCP_TOOLS,
): void {
  const unknown = canonicalizeMcpToolAllowlist(allowlist).filter(name => !knownTools.has(name));
  if (unknown.length > 0) throw new Error(`Unknown MCP tool name(s): ${unknown.join(', ')}`);
}

export function parseMcpToolAllowlist(
  raw: string | undefined = process.env[MCP_TOOL_ALLOWLIST_ENV],
): Set<string> | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${MCP_TOOL_ALLOWLIST_ENV} must be a JSON string array`);
  }
  if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string')) {
    throw new Error(`${MCP_TOOL_ALLOWLIST_ENV} must be a JSON string array`);
  }
  const canonical = canonicalizeMcpToolAllowlist(parsed);
  validateMcpToolAllowlist(canonical);
  return new Set(canonical);
}

function gatedMethod(original: (...args: any[]) => any, allowed: ReadonlySet<string>) {
  return (...args: any[]) => allowed.has(args[0]) ? original(...args) : undefined;
}

/**
 * Run `registrar` against `server` with only the allowlisted tool names reaching the server.
 * `allowlist` is normally the session's parsed gate (see `toolContextFromEnv`); it defaults to
 * this process's `CORTEX_MCP_TOOL_ALLOWLIST` for single-session stdio entries.
 */
export function registerGatedMcpTools(
  server: McpServer,
  registrar: (target: McpServer) => void,
  allowlist: ReadonlySet<string> | null = parseMcpToolAllowlist(),
): void {
  if (allowlist === null) {
    registrar(server);
    return;
  }
  const mutable = server as unknown as MutableMcpServer;
  const originalTool = mutable.tool.bind(server);
  const originalRegisterTool = mutable.registerTool.bind(server);
  mutable.tool = gatedMethod(originalTool, allowlist);
  mutable.registerTool = gatedMethod(originalRegisterTool, allowlist);
  try {
    registrar(server);
  } finally {
    mutable.tool = originalTool;
    mutable.registerTool = originalRegisterTool;
  }
}
