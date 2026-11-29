import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { requestLoopbackJson } from '@core/loopback-http.js';
import { describeModelCatalog, hostModelOptions, type ModelFieldBases } from '@core/agents/subagent/catalog.js';
import { webhookAuthHeaders, type CortexToolContext } from './context.js';

/** Every worker tool returns at once; the daemon answers within this bound. */
const TEAM_REQUEST_TIMEOUT_MS = 30 * 1000;

async function proxyTeam(ctx: CortexToolContext, action: string, payload: Record<string, unknown>): Promise<any> {
  const { body } = await requestLoopbackJson(
    'POST',
    `${ctx.webhookBaseUrl}/webhook/team`,
    { action, sessionId: ctx.sessionId, ...payload },
    webhookAuthHeaders(ctx),
    TEAM_REQUEST_TIMEOUT_MS,
  );
  if (!body?.success) throw new Error(body?.error || `${action} failed`);
  return body.data;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

const NON_BLOCKING = 'Returns immediately; reports arrive as messages. '
  + 'After dispatch, end your turn; do not wait or poll.';

const WORKER_MODEL_FIELD_BASES: ModelFieldBases = {
  model: 'Model override: pi provider/model[:thinking], claude model ID. '
    + 'Default: your model on the same backend, otherwise that backend\'s default.',
  backend: 'Backend override. Default: your backend.',
};

function workerCatalog(ctx: CortexToolContext): string {
  try { return describeModelCatalog(hostModelOptions(ctx)); }
  catch { return ''; }
}

/** One handler shape for every team tool: proxy, then render the daemon's text or the error. */
function handler<P extends Record<string, unknown>>(ctx: CortexToolContext, action: string) {
  return async (params: P) => {
    try {
      const data = await proxyTeam(ctx, action, params);
      return textResult(typeof data?.text === 'string' ? data.text : JSON.stringify(data, null, 2));
    } catch (error) {
      return textResult(`${action} error: ${(error as Error).message}`, true);
    }
  };
}

export function registerWorkerTools(server: McpServer, ctx: CortexToolContext): void {
  const described = WORKER_MODEL_FIELD_BASES;
  server.tool(
    'worker_spawn',
    'Start a persistent, isolated session with full tools for follow-up or long-running work. '
    + 'Use for multiple/splittable tasks or a new task; keep single tasks here. '
    + 'For bounded work whose result you need now, use agent. Provide a self-contained prompt; '
    + 'workers cannot see this conversation. The user can talk to them directly. '
    + 'Workers report with report_to_lead, including questions and plans for you to approve; '
    + `answer with worker_send. ${NON_BLOCKING}${workerCatalog(ctx)}`,
    {
      name: z.string().describe('Unique slug: lowercase letters, digits, hyphens; max 32 characters.'),
      prompt: z.string().describe('Complete, self-contained task for the worker.'),
      backend: z.enum(['claude', 'pi']).optional().describe(described.backend),
      model: z.string().optional().describe(described.model),
    },
    handler(ctx, 'spawn'),
  );

  server.tool(
    'worker_send',
    'Continue or redirect a worker; injects into a running turn or starts a new one. '
    + 'Reaches inactive workers too. Reuse a relevant worker rather than spawning another. '
    + NON_BLOCKING,
    {
      worker: z.string().describe('The worker name.'),
      message: z.string().describe('The message to deliver.'),
    },
    handler(ctx, 'send'),
  );

  server.tool(
    'worker_list',
    'List your workers, or inspect one with its full last report. Completion reports arrive automatically.',
    { worker: z.string().optional().describe('A worker name for its detail view.') },
    handler(ctx, 'list'),
  );

  server.tool(
    'worker_stop',
    'Stop a worker\'s current turn. worker_send continues it later.',
    { worker: z.string().describe('The worker name.') },
    handler(ctx, 'stop'),
  );
}

/** The one tool a worker gets: report to its lead, which wakes it. */
export function registerWorkerReportTools(server: McpServer, ctx: CortexToolContext): void {
  server.tool(
    'report_to_lead',
    'Send your lead a report; this wakes it. Your final reply does not, unless the turn ends with '
    + 'nothing left running or armed to wake you again. Report results, milestones, failures, '
    + 'blockers, questions and plans needing approval, mid-turn if useful (then keep working). '
    + 'Never report acknowledgements or "still running". Answers arrive as messages.',
    { text: z.string().describe('The report: conclusions, output paths, open items or the decision you need. Concise.') },
    handler(ctx, 'report'),
  );
}
