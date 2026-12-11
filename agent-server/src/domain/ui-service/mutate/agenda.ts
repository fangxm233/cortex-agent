import type { AgendaItemInfo } from '@core/types/agenda.js';
import { AgendaError } from '@domain/agenda/agenda-validate.js';
import { toItemInfo } from '@domain/agenda/agenda-view.js';
import { importFromRequest } from '@domain/agenda/agenda-ics.js';
import { agendaIcsOf, agendaOf, withSessionTitles } from '../query/agenda.js';
import type { AgendaImportResult, AgendaSettings, MutateArgs, Result, UiServiceDeps } from '../types.js';

/** Agenda errors carry their ui-service code; anything else is internal. */
async function attempt<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await run() };
  } catch (err) {
    const code = err instanceof AgendaError ? err.code : 'internal';
    return { ok: false, code, message: (err as Error).message || String(err) };
  }
}

async function info(deps: UiServiceDeps, item: Parameters<typeof toItemInfo>[0]): Promise<AgendaItemInfo> {
  return (await withSessionTitles(deps, [toItemInfo(item)]))[0];
}

export function handleAgendaAdd(deps: UiServiceDeps, args: MutateArgs<'agenda.add'>): Promise<Result<AgendaItemInfo>> {
  return attempt(async () => info(deps, await agendaOf(deps).add(args, { createdBy: { type: 'user' } })));
}

export function handleAgendaUpdate(deps: UiServiceDeps, args: MutateArgs<'agenda.update'>): Promise<Result<AgendaItemInfo>> {
  return attempt(async () => info(deps, await agendaOf(deps).update(args.id, {
    occurrence: args.occurrence, scope: args.scope, patch: args.patch,
  })));
}

export function handleAgendaRemove(deps: UiServiceDeps, args: MutateArgs<'agenda.remove'>): Promise<Result<{ removed: true }>> {
  return attempt(async () => {
    await agendaOf(deps).remove(args.id, args.occurrence, args.scope);
    return { removed: true as const };
  });
}

export function handleAgendaUpdateSettings(
  deps: UiServiceDeps, args: MutateArgs<'agenda.updateSettings'>,
): Promise<Result<AgendaSettings>> {
  return attempt(() => agendaOf(deps).updateSettings(args));
}

export function handleAgendaImportIcs(deps: UiServiceDeps, args: MutateArgs<'agenda.importIcs'>): Promise<Result<AgendaImportResult>> {
  const seam = agendaIcsOf(deps);
  return attempt(() => importFromRequest(seam.ics, args, 'fetch' in seam ? seam.fetch : undefined));
}
