import type { AgendaItemInfo } from '@core/types/agenda.js';
import { agendaService } from '@domain/agenda/agenda-service.js';
import { AgendaError } from '@domain/agenda/agenda-validate.js';
import { toItemInfo } from '@domain/agenda/agenda-view.js';
import { agendaIcs } from '@domain/agenda/agenda-ics.js';
import { t } from '@core/i18n.js';
import type { AgendaExportResult, AgendaListResult, AgendaReminderFired, AgendaSettings, QueryParams, UiServiceDeps } from '../types.js';

export function agendaOf(deps: UiServiceDeps) {
  return deps.agenda ?? agendaService;
}

/** Name the session an item wakes, so the UI can show and link it. */
export async function withSessionTitles(deps: UiServiceDeps, items: AgendaItemInfo[]): Promise<AgendaItemInfo[]> {
  return Promise.all(items.map(async (item) => {
    if (!item.wake) return item;
    const session = await deps.sessionStore.getById(item.wake.sessionId);
    return session?.label ? { ...item, wake: { ...item.wake, sessionTitle: session.label } } : item;
  }));
}

export async function handleAgendaList(deps: UiServiceDeps, params: QueryParams<'agenda.list'>): Promise<AgendaListResult> {
  const result = await agendaOf(deps).list(params);
  return { ...result, items: await withSessionTitles(deps, result.items) };
}

export async function handleAgendaGet(deps: UiServiceDeps, params: QueryParams<'agenda.get'>): Promise<AgendaItemInfo> {
  const item = await agendaOf(deps).get(params.id);
  if (!item) throw new AgendaError('not-found', t('agenda.err.notFound', { id: params.id }));
  return (await withSessionTitles(deps, [toItemInfo(item)]))[0];
}

export function handleAgendaMemos(deps: UiServiceDeps, params: QueryParams<'agenda.memos'>): Promise<AgendaItemInfo[]> {
  return agendaOf(deps).memos(params);
}

export function handleAgendaSettings(deps: UiServiceDeps): Promise<AgendaSettings> {
  return agendaOf(deps).settings();
}

export function handleAgendaRecentReminders(
  deps: UiServiceDeps, params: QueryParams<'agenda.recentReminders'>,
): Promise<AgendaReminderFired[]> {
  return agendaOf(deps).recentReminders(params.since);
}

export function agendaIcsOf(deps: UiServiceDeps) {
  return deps.agendaIcs ?? { ics: agendaIcs };
}

export function handleAgendaExportIcs(deps: UiServiceDeps, params: QueryParams<'agenda.exportIcs'>): Promise<AgendaExportResult> {
  return agendaIcsOf(deps).ics.exportIcs(params);
}
