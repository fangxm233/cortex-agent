// The agenda's one writer. The UI (tRPC) and the agent tools (webhook) both call this; every change
// publishes a content-free `agenda.changed`, which clients refetch on and the reminder engine
// re-arms on.

import { randomBytes } from 'node:crypto';
import { t } from '@core/i18n.js';
import type {
  AgendaCreatedBy, AgendaFile, AgendaItem, AgendaItemInfo, AgendaItemInput, AgendaListQuery, AgendaListResult, AgendaMemosQuery, AgendaPatch,
  AgendaReminderFired, AgendaScope, AgendaSettings, AgendaSettingsPatch, AgendaTimedItem,
} from '@core/types/agenda.js';
import type { CortexEventInput } from '@events/index.js';
import { projectStore } from '@domain/projects/project-store.js';
import { ctx as jobCtx } from '@domain/scheduling/job-registry.js';
import { AgendaRepo } from '@store/agenda-repo.js';
import { applyAll, applyThis, effectiveScope, removeScoped, splitFollowing, withFields, type ScopeContext } from './agenda-scope.js';
import { AgendaError, checkReminders, invalid, isTimed, normalizeFields } from './agenda-validate.js';
import { listAgenda, listMemos } from './agenda-view.js';
import { isValidTimeZone, systemTimeZone } from './zoned-time.js';

export interface AgendaServiceDeps {
  repo: Pick<AgendaRepo, 'read' | 'mutate'>;
  publish: (event: CortexEventInput) => void;
  now: () => number;
  newId: () => string;
  projectExists: (id: string) => boolean;
}

export interface AddOptions {
  createdBy: AgendaCreatedBy;
  wake?: { sessionId: string };
  icsUid?: string;
}

export interface UpdateRequest {
  occurrence?: string;
  scope?: AgendaScope;
  patch: AgendaPatch;
}

export function newAgendaId(): string {
  const n = randomBytes(6).readUIntBE(0, 6);
  return `ag_${n.toString(36).padStart(8, '0').slice(-8)}`;
}

function notFound(id: string): AgendaError {
  return new AgendaError('not-found', t('agenda.err.notFound', { id }));
}

function indexOf(data: AgendaFile, id: string): number {
  const index = data.items.findIndex((item) => item.id === id);
  if (index < 0) throw notFound(id);
  return index;
}

function changedProject(before: AgendaItem | undefined, after: AgendaItem | undefined): string | undefined {
  const a = before?.projectId;
  const b = after?.projectId;
  if (before && after && a !== b) return undefined;
  return a ?? b;
}

function checkSettings(patch: AgendaSettingsPatch, cur: AgendaSettings): AgendaSettings {
  if (patch.defaultTimezone !== undefined && !isValidTimeZone(patch.defaultTimezone)) {
    throw invalid('agenda.err.timezone', { tz: patch.defaultTimezone });
  }
  const reminders = patch.defaultReminders;
  return {
    defaultTimezone: patch.defaultTimezone ?? cur.defaultTimezone,
    defaultReminders: {
      event: reminders?.event ? checkReminders(reminders.event) : cur.defaultReminders.event,
      deadline: reminders?.deadline ? checkReminders(reminders.deadline) : cur.defaultReminders.deadline,
      milestone: reminders?.milestone ? checkReminders(reminders.milestone) : cur.defaultReminders.milestone,
    },
    imReminders: patch.imReminders ?? cur.imReminders,
  };
}

export function createAgendaService(deps: AgendaServiceDeps) {
  const scopeContext = (settings: AgendaSettings): ScopeContext => ({
    now: deps.now(), newId: deps.newId, projectExists: deps.projectExists, settings,
  });
  const changed = (projectId?: string) => deps.publish({ type: 'agenda.changed', ...(projectId ? { projectId } : {}) });

  /** Build a new item from input; a timed one takes its zone and reminders from settings when absent. */
  function build(input: AgendaItemInput, settings: AgendaSettings, opts: AddOptions): AgendaItem {
    const now = deps.now();
    const fields = normalizeFields(input.kind === 'memo' ? input : {
      ...input,
      timezone: input.timezone ?? settings.defaultTimezone,
      reminders: input.reminders ?? settings.defaultReminders[input.kind] ?? [],
    }, deps);
    if (fields.kind === 'memo' && opts.wake) throw invalid('agenda.err.memoTime');
    const shell: AgendaItem = {
      id: deps.newId(), kind: 'memo', title: fields.title, status: 'open', createdBy: opts.createdBy,
      ...(opts.icsUid ? { icsUid: opts.icsUid } : {}), reminderState: {}, createdAt: now, updatedAt: now,
    };
    const item = withFields(shell, fields, now);
    if (isTimed(item) && opts.wake) item.wake = opts.wake;
    return item;
  }

  async function add(input: AgendaItemInput, opts: AddOptions): Promise<AgendaItem> {
    const item = await deps.repo.mutate((data) => {
      const next = build(input, data.settings, opts);
      data.items.push(next);
      return { next: data, result: next };
    });
    changed(item.projectId);
    return item;
  }

  /** Apply an update in place; a `following` split appends the new series and returns it. */
  function updateIn(data: AgendaFile, id: string, req: UpdateRequest): { before: AgendaItem; after: AgendaItem } {
    const index = indexOf(data, id);
    const item = data.items[index];
    const ctx = scopeContext(data.settings);
    const scope = effectiveScope(item, req.occurrence, req.scope);
    const part = isTimed(item) && scope !== 'all' ? partOfSeries(item, req, scope, ctx) : null;
    if (part?.occurrence) {
      data.items[index] = part.occurrence;
      return { before: item, after: part.occurrence };
    }
    const split = part?.following;
    if (!split) {
      data.items[index] = applyAll(item, req.patch, ctx);
      return { before: item, after: data.items[index] };
    }
    const next = applyAll(split.next, req.patch, ctx);
    data.items[index] = split.old;
    data.items.push(next);
    return { before: item, after: next };
  }

  /** Scope `this` or `following` on a series; a series turns into a memo only as a whole. */
  function partOfSeries(item: AgendaTimedItem, req: UpdateRequest, scope: AgendaScope, ctx: ScopeContext) {
    if (req.patch.kind === 'memo') throw invalid('agenda.err.memoScope');
    if (scope === 'this') return { occurrence: applyThis(item, req.occurrence!, req.patch, ctx) };
    return { following: splitFollowing(item, req.occurrence!, ctx) };
  }

  async function update(id: string, req: UpdateRequest): Promise<AgendaItem> {
    const { before, after } = await deps.repo.mutate((data) => ({ next: data, result: updateIn(data, id, req) }));
    changed(changedProject(before, after));
    return after;
  }

  async function remove(id: string, occurrence?: string, scope?: AgendaScope): Promise<void> {
    const before = await deps.repo.mutate((data) => {
      const index = indexOf(data, id);
      const item = data.items[index];
      const next = removeScoped(item, occurrence, scope, deps.now());
      if (next) data.items[index] = next;
      else data.items.splice(index, 1);
      return { next: data, result: item };
    });
    changed(before.projectId);
  }

  async function get(id: string): Promise<AgendaItem | null> {
    return (await deps.repo.read()).items.find((item) => item.id === id) ?? null;
  }

  async function list(q: AgendaListQuery): Promise<AgendaListResult> {
    return listAgenda((await deps.repo.read()).items, q, deps.now());
  }

  async function memos(q: AgendaMemosQuery): Promise<AgendaItemInfo[]> {
    return listMemos((await deps.repo.read()).items, q);
  }

  async function settings(): Promise<AgendaSettings> {
    return (await deps.repo.read()).settings;
  }

  async function updateSettings(patch: AgendaSettingsPatch): Promise<AgendaSettings> {
    const next = await deps.repo.mutate((data) => {
      data.settings = checkSettings(patch, data.settings);
      return { next: data, result: data.settings };
    });
    changed();
    return next;
  }

  async function recentReminders(since: number): Promise<AgendaReminderFired[]> {
    return (await deps.repo.read()).recentFired.filter((r) => r.firedAt > since);
  }

  /** A deleted project leaves its items in place, unfiled. */
  async function clearProject(projectId: string): Promise<number> {
    const count = await deps.repo.mutate((data) => {
      let n = 0;
      for (const item of data.items) {
        if (item.projectId !== projectId) continue;
        delete item.projectId;
        item.updatedAt = deps.now();
        n += 1;
      }
      return { next: data, result: n };
    });
    if (count > 0) changed();
    return count;
  }

  return { add, update, remove, get, list, memos, settings, updateSettings, recentReminders, clearProject };
}

export type AgendaService = ReturnType<typeof createAgendaService>;

export const agendaRepo = new AgendaRepo({ timeZone: systemTimeZone });

export const productionAgendaDeps: AgendaServiceDeps = {
  repo: agendaRepo,
  publish: (event) => jobCtx.bus?.publish(event),
  now: () => Date.now(),
  newId: newAgendaId,
  projectExists: (id) => projectStore.exists(id),
};

export const agendaService: AgendaService = createAgendaService(productionAgendaDeps);
