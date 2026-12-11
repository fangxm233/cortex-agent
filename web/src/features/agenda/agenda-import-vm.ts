import { fmt } from '@/i18n/fmt';
import type { Vocab } from '@/i18n';
import type { AgendaConflict, AgendaImportRequest, AgendaImportResult } from './agenda-types';

// The ICS import panel's form and the `agenda.importIcs` input it maps to. The file is read as
// text in the browser; a URL is fetched by the server. The target project is one select: keep
// what the file says, no project, or one project.

export type ImportSource = 'file' | 'url';

export const IMPORT_KEEP_PROJECT = '@keep';
export const IMPORT_NO_PROJECT = '@none';
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

export interface ImportForm {
  source: ImportSource;
  fileName: string;
  fileText: string;
  url: string;
  target: string;
  onlyFuture: boolean;
  onConflict: AgendaConflict;
  useDefaultReminders: boolean;
}

export type ImportError = 'source' | 'url' | 'tooLarge';

export function defaultImportForm(): ImportForm {
  return {
    source: 'file', fileName: '', fileText: '', url: '', target: IMPORT_KEEP_PROJECT,
    onlyFuture: true, onConflict: 'update', useDefaultReminders: true,
  };
}

const URL_SCHEMES = new Set(['http:', 'https:', 'webcal:']);

function urlOk(text: string): boolean {
  try {
    return URL_SCHEMES.has(new URL(text.trim()).protocol);
  } catch {
    return false;
  }
}

export function importError(form: ImportForm): ImportError | null {
  if (form.source === 'url') {
    if (!form.url.trim()) return 'source';
    return urlOk(form.url) ? null : 'url';
  }
  if (!form.fileText) return 'source';
  return new TextEncoder().encode(form.fileText).length > MAX_IMPORT_BYTES ? 'tooLarge' : null;
}

function targetProject(target: string): { projectId?: string | null } {
  if (target === IMPORT_KEEP_PROJECT) return {};
  return { projectId: target === IMPORT_NO_PROJECT ? null : target };
}

/** The `agenda.importIcs` input, or null while the form has no usable source. */
export function importInput(form: ImportForm, dryRun: boolean): AgendaImportRequest | null {
  if (importError(form)) return null;
  const source = form.source === 'url' ? { url: form.url.trim() } : { text: form.fileText };
  return {
    ...source,
    ...targetProject(form.target),
    onlyFuture: form.onlyFuture,
    useDefaultReminders: form.useDefaultReminders,
    onConflict: form.onConflict,
    dryRun,
  };
}

/** A new file replaces the old one and switches the source to it. */
export function withFile(form: ImportForm, fileName: string, fileText: string): ImportForm {
  return { ...form, source: 'file', fileName, fileText };
}

type SummaryCounts = Pick<AgendaImportResult, 'total' | 'events' | 'deadlines' | 'milestones' | 'memos' | 'repeating'>;

/** `5 items · 2 events · 1 deadlines · 0 milestones · 1 repeating`; the milestone count is left out
 *  only when the server predates milestones and does not report it. */
export function importSummary(result: SummaryCounts, L: Vocab): string {
  const parts = [fmt(L.agImportTotal, { n: result.total }), fmt(L.agImportEvents, { n: result.events }), fmt(L.agImportDeadlines, { n: result.deadlines })];
  if (result.milestones != null) parts.push(fmt(L.agImportMilestones, { n: result.milestones }));
  if (result.memos != null) parts.push(fmt(L.agImportMemos, { n: result.memos }));
  parts.push(fmt(L.agImportRepeating, { n: result.repeating }));
  return parts.join(' · ');
}

