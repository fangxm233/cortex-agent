// ICS import and export against the agenda store. An import is planned in full first (so a dry run
// shows exactly what a real one would do), then committed in one write with one `agenda.changed`.

import type {
  AgendaExportRequest, AgendaExportResult, AgendaFile, AgendaImportAction, AgendaImportRequest, AgendaImportResult,
  AgendaItem, AgendaOverride, AgendaTimedItem,
} from '@core/types/agenda.js';
import { t } from '@core/i18n.js';
import { productionAgendaDeps, type AgendaServiceDeps } from './agenda-service.js';
import { fetchCalendar, type FetchLike } from './ics-fetch.js';
import { withFields } from './agenda-scope.js';
import { invalid, isTimed, normalizeFields, type AgendaFields } from './agenda-validate.js';
import { exportUid, serializeIcs } from './ics-export.js';
import { parseIcs, type IcsDraft, type IcsTimedDraft } from './ics-import.js';
import { isSeriesDate } from './recurrence.js';
import { todayIn } from './zoned-time.js';

const MAX_WARNINGS = 50;
const MAX_PREVIEW = 20;

type Plan = { items: AgendaItem[]; result: AgendaImportResult };
type ImportOptions = Omit<AgendaImportRequest, 'url'> & { text: string };

function exportFilename(projectId: string | undefined, today: string): string {
  const scope = projectId ? `-${projectId.replace(/[^A-Za-z0-9_-]/g, '-')}` : '';
  return `cortex-agenda${scope}-${today.replace(/-/g, '')}.ics`;
}

/** Overrides and exdates only for dates the rule really produces. */
function keyedBySeries(item: AgendaTimedItem, draft: IcsTimedDraft): Pick<AgendaTimedItem, 'exdates' | 'overrides'> {
  if (!item.repeat) return {};
  const shape = { start: item.start, repeat: item.repeat };
  const exdates = draft.exdates.filter((d) => isSeriesDate(shape, d));
  const overrides: Record<string, AgendaOverride> = {};
  for (const [date, o] of Object.entries(draft.overrides)) if (isSeriesDate(shape, date) && Object.keys(o).length) overrides[date] = o;
  return { ...(exdates.length ? { exdates } : {}), ...(Object.keys(overrides).length ? { overrides } : {}) };
}

const KIND_COUNTERS = { event: 'events', deadline: 'deadlines', milestone: 'milestones', memo: 'memos' } as const;

function emptyResult(dryRun: boolean): AgendaImportResult {
  return {
    dryRun, total: 0, created: 0, updated: 0, skipped: 0, events: 0, deadlines: 0, milestones: 0, memos: 0, repeating: 0,
    warnings: [], preview: [],
  };
}

export function createAgendaIcs(deps: AgendaServiceDeps) {
  function projectFor(draft: IcsDraft, req: ImportOptions): string | undefined {
    if (req.projectId !== undefined) return req.projectId ?? undefined;
    return draft.projectHint && deps.projectExists(draft.projectHint) ? draft.projectHint : undefined;
  }

  function fieldsFor(draft: IcsDraft, req: ImportOptions, data: AgendaFile): AgendaFields {
    if (draft.kind === 'memo') {
      return normalizeFields({ kind: 'memo', title: draft.title, notes: draft.notes, projectId: projectFor(draft, req) }, deps);
    }
    const defaults = req.useDefaultReminders === false ? [] : data.settings.defaultReminders[draft.kind];
    return normalizeFields({
      kind: draft.kind, title: draft.title, allDay: draft.allDay, start: draft.start, end: draft.end,
      timezone: draft.timezone, location: draft.location, notes: draft.notes, projectId: projectFor(draft, req),
      reminders: draft.reminders ?? defaults, repeat: draft.repeat,
    }, deps);
  }

  /** The item a draft becomes: a fresh one, or the matching existing one with replaced fields. */
  function itemFor(draft: IcsDraft, fields: AgendaFields, existing: AgendaItem | undefined, now: number): AgendaItem {
    const base: AgendaItem = existing ?? {
      id: deps.newId(), kind: 'memo', title: draft.title, status: 'open', createdBy: { type: 'user' },
      reminderState: {}, createdAt: now, updatedAt: now,
    };
    const next = withFields({ ...base, icsUid: draft.icsUid }, fields, now);
    if (isTimed(next) && draft.kind !== 'memo') {
      delete next.exdates;
      delete next.overrides;
      Object.assign(next, keyedBySeries(next, draft));
      next.status = !next.repeat && next.kind === 'deadline' ? draft.status : 'open';
    } else if (next.kind === 'memo' && draft.kind === 'memo') {
      next.status = draft.status;
      if (draft.status === 'done') next.completedAt = draft.completedAt ?? next.completedAt ?? now;
      else delete next.completedAt;
    }
    return next;
  }

  function previewRow(draft: IcsDraft, action: AgendaImportAction): AgendaImportResult['preview'][number] {
    if (draft.kind === 'memo') return { title: draft.title, kind: draft.kind, repeating: false, action };
    return { title: draft.title, kind: draft.kind, start: draft.start, timezone: draft.timezone, repeating: Boolean(draft.repeat), action };
  }

  function record(result: AgendaImportResult, draft: IcsDraft, action: AgendaImportAction, item?: AgendaItem): void {
    if (action === 'skip') result.skipped += 1;
    else if (item) {
      const counter = KIND_COUNTERS[item.kind];
      result[action === 'create' ? 'created' : 'updated'] += 1;
      result[counter] = (result[counter] ?? 0) + 1;
      if (isTimed(item) && item.repeat) result.repeating += 1;
    }
    if (result.preview.length < MAX_PREVIEW) result.preview.push(previewRow(draft, action));
  }

  function planOne(draft: IcsDraft, req: ImportOptions, data: AgendaFile, items: AgendaItem[], result: AgendaImportResult): void {
    const index = items.findIndex((i) => i.icsUid === draft.icsUid || exportUid({ id: i.id }) === draft.icsUid);
    if (index >= 0 && req.onConflict === 'skip') return record(result, draft, 'skip');
    let fields: AgendaFields;
    try {
      fields = fieldsFor(draft, req, data);
    } catch (e) {
      result.warnings.push(t('agenda.ics.warn.invalid', { title: draft.title, reason: (e as Error).message }));
      return record(result, draft, 'skip');
    }
    const item = itemFor(draft, fields, items[index], deps.now());
    if (index >= 0) items[index] = item;
    else items.push(item);
    record(result, draft, index >= 0 ? 'update' : 'create', item);
  }

  function plan(data: AgendaFile, req: ImportOptions): Plan {
    if (req.projectId && !deps.projectExists(req.projectId)) throw invalid('agenda.err.project', { project: req.projectId });
    const parsed = parseIcs(req.text, { defaultTimezone: data.settings.defaultTimezone, now: deps.now(), onlyFuture: req.onlyFuture !== false });
    const result = emptyResult(req.dryRun === true);
    result.total = parsed.total;
    result.skipped = parsed.dropped;
    result.warnings.push(...parsed.warnings);
    const items = [...data.items];
    for (const draft of parsed.drafts) planOne(draft, req, data, items, result);
    result.warnings = result.warnings.slice(0, MAX_WARNINGS);
    return { items, result };
  }

  async function importIcs(req: ImportOptions): Promise<AgendaImportResult> {
    if (req.dryRun) return plan(structuredClone(await deps.repo.read()), req).result;
    const result = await deps.repo.mutate((data) => {
      const p = plan(data, req);
      data.items = p.items;
      return { next: data, result: p.result };
    });
    if (result.created + result.updated > 0) deps.publish({ type: 'agenda.changed' });
    return result;
  }

  async function exportIcs(req: AgendaExportRequest): Promise<AgendaExportResult> {
    const data = await deps.repo.read();
    const ids = req.ids?.length ? new Set(req.ids) : null;
    const items = data.items.filter((i) => (!req.projectId || i.projectId === req.projectId) && (!ids || ids.has(i.id)));
    const now = deps.now();
    return {
      filename: exportFilename(req.projectId, todayIn(now, data.settings.defaultTimezone)),
      text: serializeIcs(items, now), count: items.length,
    };
  }

  return { importIcs, exportIcs };
}

export type AgendaIcs = ReturnType<typeof createAgendaIcs>;

/** Text or URL → import, for callers holding a request as the UI sends it. */
export async function importFromRequest(ics: AgendaIcs, req: AgendaImportRequest, fetchImpl?: FetchLike): Promise<AgendaImportResult> {
  const hasText = typeof req.text === 'string' && req.text.length > 0;
  const hasUrl = typeof req.url === 'string' && req.url.trim().length > 0;
  if (hasText === hasUrl) throw invalid('agenda.ics.err.source');
  const text = hasText ? req.text! : await fetchCalendar(req.url!, fetchImpl);
  const { url: _url, ...rest } = req;
  return ics.importIcs({ ...rest, text });
}

export const agendaIcs: AgendaIcs = createAgendaIcs(productionAgendaDeps);
