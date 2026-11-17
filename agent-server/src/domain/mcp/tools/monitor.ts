import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { requestLoopbackJson } from '@core/loopback-http.js';
import { webhookAuthHeaders, type CortexToolContext } from './context.js';

async function proxy(ctx: CortexToolContext, action: string, payload: Record<string, unknown>): Promise<unknown> {
  const { body } = await requestLoopbackJson(
    'POST',
    `${ctx.webhookBaseUrl}/webhook/monitor`,
    { action, sessionId: ctx.sessionId, channel: ctx.channel, project: ctx.project, ...payload },
    webhookAuthHeaders(ctx),
  );
  if (!body.success) throw new Error(body.error || `monitor ${action} failed`);
  return body.data;
}

function reply(run: () => Promise<unknown>) {
  return run().then(
    (data) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] }),
    (e: Error) => ({ content: [{ type: 'text' as const, text: e.message }], isError: true as const }),
  );
}

export function registerMonitorTools(server: McpServer, ctx: CortexToolContext): void {
  server.tool(
    'monitor_start',
    'Watch a command in the background instead of polling with sleep. Each stdout line is an event '
    + '(append 2>&1 for stderr); filter in the command, e.g. `tail -n0 -F log | grep --line-buffered ERROR`. '
    + 'Lines are batched into wakes of this session. Ends on exit, deadline or wake limit. End your turn after starting.',
    {
      command: z.string().describe('Shell command; each stdout line is an event.'),
      label: z.string().describe('Short name shown on wakes.'),
      device: z.string().optional().describe('Connected device to run on; omit for this machine.'),
      timeout_minutes: z.number().optional().describe('Deadline (default 60, max 1440).'),
      max_wakes: z.number().optional().describe('Wake limit (default 20, max 100).'),
    },
    (args: any) => reply(() => proxy(ctx, 'start', {
      command: args.command, label: args.label, device: args.device, cwd: process.cwd(),
      timeoutMinutes: args.timeout_minutes, maxWakes: args.max_wakes,
    })),
  );

  server.tool(
    'monitor_stop',
    'Stop a monitor this session started.',
    { id: z.string().describe('Monitor id (mon_…).') },
    (args: any) => reply(() => proxy(ctx, 'stop', { id: args.id })),
  );
}
