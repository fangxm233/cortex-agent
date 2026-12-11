import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { requestLoopbackJson } from '@core/loopback-http.js';
import { webhookAuthHeaders, type CortexToolContext } from './context.js';

async function proxy(ctx: CortexToolContext, action: string, payload: Record<string, unknown>): Promise<unknown> {
  const { body } = await requestLoopbackJson(
    'POST',
    `${ctx.webhookBaseUrl}/webhook/agenda`,
    { ...payload, action, sessionId: ctx.sessionId, channel: ctx.channel, callerProject: ctx.project },
    webhookAuthHeaders(ctx),
  );
  if (!body.success) throw new Error(body.error || `agenda ${action} failed`);
  return body.data;
}

function reply(run: () => Promise<unknown>) {
  return run().then(
    (data) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] }),
    (e: Error) => ({ content: [{ type: 'text' as const, text: e.message }], isError: true as const }),
  );
}

const TIME_HELP = 'Wall clock in the item time zone: "YYYY-MM-DDTHH:mm", or "YYYY-MM-DD" for all day.';

const KINDS = ['event', 'deadline', 'milestone', 'memo'] as const;
const KIND_HELP = 'event (has an end), deadline (due, can be done), milestone (a point in time such as a results date) '
  + 'or memo (an undated note or to-do: no time fields, can be done).';

const repeat = z.object({
  freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: z.number().optional().describe('Every N days/weeks/months/years (default 1).'),
  weekdays: z.array(z.union([z.number(), z.string()])).optional().describe('Weekly only: 0=Sun..6=Sat or names ("mon").'),
  until: z.string().optional().describe('Last date YYYY-MM-DD, inclusive.'),
  count: z.number().optional().describe('Number of occurrences; not with until.'),
});

const fields = {
  title: z.string().optional(),
  start: z.string().optional().describe(`${TIME_HELP} Not for memos.`),
  end: z.string().optional().describe('Events only; same form as start.'),
  all_day: z.boolean().optional(),
  timezone: z.string().optional().describe('IANA zone (AoE = "Etc/GMT+12"); default: the agenda default zone.'),
  location: z.string().optional(),
  project: z.string().optional(),
  notes: z.string().optional(),
  reminders: z.array(z.string()).optional().describe('Offsets before the time: "1d", "2h", "15m", "0m" (at time).'),
  wake_me: z.boolean().optional().describe('Wake this session when a reminder fires.'),
};

const target = {
  id: z.string().describe('Item id, or "<id>@<YYYY-MM-DD>" for one occurrence.'),
  occurrence: z.string().optional().describe('Original date YYYY-MM-DD of one occurrence of a repeating item.'),
  scope: z.enum(['this', 'following', 'all']).optional().describe('Repeating items: default "this" with an occurrence, else "all".'),
};

function registerAgendaItemTools(server: McpServer, ctx: CortexToolContext): void {
  server.tool(
    'agenda_list',
    'List agenda events, deadlines and milestones (each repeat expanded), plus open overdue deadlines and, in a separate "memos" section, open memos (undated notes/to-dos). Times come in the item zone and UTC, with how far from now.',
    {
      from: z.string().optional().describe('Date or date-time (default now), in the agenda default zone.'),
      to: z.string().optional().describe('Date (inclusive) or date-time; default from + days.'),
      days: z.number().optional().describe('Range length when to is omitted (default 14).'),
      project: z.string().optional(),
      kind: z.enum(KINDS).optional().describe('"memo": only memos; another kind leaves memos out.'),
      include_done: z.boolean().optional().describe('Also done deadlines and memos.'),
      query: z.string().optional().describe('Match in title, location or notes.'),
    },
    (args: any) => reply(() => proxy(ctx, 'list', args)),
  );

  server.tool(
    'agenda_add',
    'Add an agenda event, deadline, milestone or memo the user sees in the Agenda UI; timed kinds get reminders (toast, phone, IM). Project defaults to this session\'s project.',
    {
      kind: z.enum(KINDS).describe(KIND_HELP),
      ...fields,
      title: z.string(),
      start: z.string().optional().describe(`${TIME_HELP} Required except for a memo.`),
      repeat: repeat.optional(),
    },
    (args: any) => reply(() => proxy(ctx, 'add', args)),
  );

  server.tool(
    'agenda_update',
    'Change an agenda item, one occurrence, or this-and-following occurrences. Only the given fields change; "" clears end/location/notes/project. kind "memo" turns an item into an undated memo and drops its time fields (a repeating one only with scope "all"); a memo becomes a timed kind given start.',
    {
      ...target,
      kind: z.enum(KINDS).optional().describe(KIND_HELP),
      ...fields,
      repeat: repeat.nullable().optional().describe('null removes the repeat rule.'),
      status: z.enum(['open', 'done']).optional().describe('Deadlines and memos; name the occurrence for a repeating deadline.'),
      wake_me: z.boolean().optional().describe('true: wake this session on reminders; false: stop waking.'),
    },
    (args: any) => reply(() => proxy(ctx, 'update', args)),
  );

}

function registerAgendaIcsTools(server: McpServer, ctx: CortexToolContext): void {
  server.tool(
    'agenda_import',
    'Import an .ics calendar (file on the server host, or http(s)/webcal URL fetched once) into the agenda. Entries with a UID already imported are updated (or skipped). Use dry_run to preview.',
    {
      source: z.string().describe('Absolute path on the server host, or an http(s)/webcal URL.'),
      project: z.string().optional().describe('File every imported item under this project (default: none, or the project a Cortex export names).'),
      only_future: z.boolean().optional().describe('Skip items and series that already ended (default true).'),
      on_conflict: z.enum(['update', 'skip']).optional().describe('An entry matching an existing item (default update).'),
      dry_run: z.boolean().optional().describe('Report what would happen without importing.'),
    },
    (args: any) => reply(() => proxy(ctx, 'import', args)),
  );

  server.tool(
    'agenda_export',
    'Write agenda items to an .ics file on the server host (importable by Google, Apple, Outlook, Thunderbird).',
    {
      path: z.string().describe('Absolute path of the .ics file to write on the server host.'),
      project: z.string().optional().describe('Only this project\'s items.'),
      ids: z.array(z.string()).optional().describe('Only these items.'),
    },
    (args: any) => reply(() => proxy(ctx, 'export', args)),
  );
}

export function registerAgendaTools(server: McpServer, ctx: CortexToolContext): void {
  registerAgendaItemTools(server, ctx);
  server.tool(
    'agenda_delete',
    'Delete an agenda item, one occurrence, or this-and-following occurrences.',
    target,
    (args: any) => reply(() => proxy(ctx, 'delete', args)),
  );
  registerAgendaIcsTools(server, ctx);
}
