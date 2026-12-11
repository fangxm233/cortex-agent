// `/webhook/agenda`: the daemon side of the agenda_* MCP tools. Arguments arrive in the tools'
// snake_case and loose time formats; replies are compact JSON an agent reads directly.

import type { AgendaItemInput, AgendaPatch, AgendaRepeat } from '@core/types/agenda.js';
import { projectStore } from '@domain/projects/project-store.js';
import { agendaService, type AgendaService } from '@domain/agenda/agenda-service.js';
import { coerceWall, parseOffset, parseWeekday, rangeBound, splitOccurrenceId } from '@domain/agenda/agenda-tool-args.js';
import { itemView, listView } from '@domain/agenda/agenda-tool-format.js';
import { AgendaError, invalid } from '@domain/agenda/agenda-validate.js';

export interface AgendaWebhookReply {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface AgendaWebhookDeps {
  service: AgendaService;
  now: () => number;
  projectExists: (id: string) => boolean;
}

const productionDeps: AgendaWebhookDeps = {
  service: agendaService,
  now: () => Date.now(),
  projectExists: (id) => projectStore.exists(id),
};

type Args = Record<string, any>;
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 366;

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** undefined keeps, '' or null clears, anything else must read as a wall time. */
function wallArg(value: unknown, timeZone: string, errKey: string): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  const wall = coerceWall(String(value), timeZone);
  if (!wall) throw invalid(errKey, { value: String(value) });
  return wall;
}

function repeatArg(value: unknown): AgendaRepeat | null | undefined {
  if (value === undefined || value === null) return value as null | undefined;
  const r = value as Args;
  return {
    freq: r.freq, interval: r.interval ?? 1,
    ...(Array.isArray(r.weekdays) ? { weekdays: r.weekdays.map(parseWeekday) } : {}),
    ...(r.until !== undefined ? { until: r.until } : {}),
    ...(r.count !== undefined ? { count: r.count } : {}),
  };
}

function definedOnly<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/** The item fields an add or update call names, in service shape. */
function fieldsFrom(a: Args, timeZone: string): Partial<AgendaItemInput> {
  return definedOnly({
    kind: a.kind, title: a.title, allDay: a.all_day,
    start: wallArg(a.start, timeZone, 'agenda.err.start'), end: wallArg(a.end, timeZone, 'agenda.err.end'),
    timezone: a.timezone, location: a.location, notes: a.notes, projectId: a.project,
    reminders: Array.isArray(a.reminders) ? a.reminders.map(parseOffset) : undefined,
    repeat: repeatArg(a.repeat),
  });
}

/** The caller's project files a new item unless it is the catch-all `general`. */
function defaultProject(a: Args, deps: AgendaWebhookDeps): string | undefined {
  const project = str(a.project);
  if (project) return project;
  const caller = str(a.callerProject);
  return caller && caller !== 'general' && deps.projectExists(caller) ? caller : undefined;
}

async function listOp(a: Args, deps: AgendaWebhookDeps): Promise<unknown> {
  const tz = (await deps.service.settings()).defaultTimezone;
  const now = deps.now();
  const from = a.from ? rangeBound(String(a.from), tz, 'from') : now;
  const days = Math.min(MAX_DAYS, Math.max(1, Number(a.days) || DEFAULT_DAYS));
  const to = a.to ? rangeBound(String(a.to), tz, 'to') : from + days * DAY_MS;
  const result = await deps.service.list(definedOnly({
    from, to, projectId: str(a.project) || undefined, kind: a.kind, includeDone: a.include_done === true,
    query: str(a.query) || undefined,
  }));
  return listView(result, now, tz);
}

async function addOp(a: Args, deps: AgendaWebhookDeps): Promise<unknown> {
  const tz = str(a.timezone) || (await deps.service.settings()).defaultTimezone;
  const sessionId = str(a.sessionId);
  if (a.wake_me && !sessionId) throw invalid('agenda.err.wake');
  const input = { ...fieldsFrom(a, tz), projectId: defaultProject(a, deps) } as AgendaItemInput;
  const item = await deps.service.add(input, {
    createdBy: sessionId ? { type: 'agent', sessionId } : { type: 'user' },
    ...(a.wake_me ? { wake: { sessionId } } : {}),
  });
  return itemView(item, deps.now());
}

function wakeArg(a: Args): AgendaPatch['wake'] {
  if (a.wake_me === undefined) return undefined;
  if (!a.wake_me) return null;
  if (!str(a.sessionId)) throw invalid('agenda.err.wake');
  return { sessionId: str(a.sessionId) };
}

async function updateOp(a: Args, deps: AgendaWebhookDeps): Promise<unknown> {
  const { id, occurrence } = splitOccurrenceId(str(a.id), str(a.occurrence) || undefined);
  const current = await deps.service.get(id);
  const tz = str(a.timezone) || current?.timezone || (await deps.service.settings()).defaultTimezone;
  const patch: AgendaPatch = definedOnly({ ...fieldsFrom(a, tz), status: a.status, wake: wakeArg(a) });
  const item = await deps.service.update(id, { occurrence, scope: a.scope, patch });
  return itemView(item, deps.now());
}

async function deleteOp(a: Args, deps: AgendaWebhookDeps): Promise<unknown> {
  const { id, occurrence } = splitOccurrenceId(str(a.id), str(a.occurrence) || undefined);
  await deps.service.remove(id, occurrence, a.scope);
  return { deleted: id, ...(occurrence ? { occurrence, scope: a.scope ?? 'this' } : {}) };
}

const OPS: Record<string, (a: Args, deps: AgendaWebhookDeps) => Promise<unknown>> = {
  list: listOp, add: addOp, update: updateOp, delete: deleteOp,
};

export async function handleAgendaWebhook(data: Args, deps: AgendaWebhookDeps = productionDeps): Promise<AgendaWebhookReply> {
  const op = Object.hasOwn(OPS, data?.action) ? OPS[data.action] : null;
  if (!op) return { success: false, error: `unknown action: ${String(data?.action)}` };
  try {
    return { success: true, data: await op(data, deps) };
  } catch (e) {
    const message = (e as Error).message;
    return { success: false, error: e instanceof AgendaError ? message : `agenda ${data.action} failed: ${message}` };
  }
}
