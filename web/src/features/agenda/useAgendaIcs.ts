import { useCallback } from 'react';
import { apiBase } from '@/lib/desktop-config';
import { useDownloadUrl } from '@/features/media/useDownloadFile';

// ICS export: the server serves the file from a GET route, so every shell saves it the way it saves
// any download (desktop save dialog-free write, Android DownloadManager, browser anchor).

export const AGENDA_EXPORT_PATH = '/api/agenda/export.ics';

export function agendaExportUrl(projectId?: string): string {
  const qs = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
  return `${apiBase()}${AGENDA_EXPORT_PATH}${qs}`;
}

export function agendaExportName(projectId?: string): string {
  return projectId ? `cortex-agenda-${projectId.replace(/[^\w.-]+/g, '-')}.ics` : 'cortex-agenda.ics';
}

export function useAgendaExport(): (projectId?: string) => void {
  const download = useDownloadUrl();
  return useCallback((projectId?: string) => download(agendaExportUrl(projectId), agendaExportName(projectId)), [download]);
}
