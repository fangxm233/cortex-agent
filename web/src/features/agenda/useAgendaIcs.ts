import { useCallback } from 'react';
import { apiBase } from '@/lib/desktop-config';
import { deviceTimeZone, zonedDateKey } from '@/lib/zoned-time';
import { useDownloadUrl } from '@/features/media/useDownloadFile';

// ICS export: the server serves the file from a GET route, so every shell saves it the way it saves
// any download (desktop save dialog-free write, Android DownloadManager, browser anchor).

export const AGENDA_EXPORT_PATH = '/api/agenda/export.ics';

export function agendaExportUrl(projectId?: string): string {
  const qs = projectId ? `?${new URLSearchParams({ projectId }).toString()}` : '';
  return `${apiBase()}${AGENDA_EXPORT_PATH}${qs}`;
}

/** The server's file name, for shells that save under a name of their own: `cortex-agenda-<project>-20261211.ics`. */
export function agendaExportName(projectId?: string, now = Date.now()): string {
  const scope = projectId ? `-${projectId.replace(/[^A-Za-z0-9_-]/g, '-')}` : '';
  return `cortex-agenda${scope}-${zonedDateKey(now, deviceTimeZone()).replace(/-/g, '')}.ics`;
}

export function useAgendaExport(): (projectId?: string) => void {
  const download = useDownloadUrl();
  return useCallback((projectId?: string) => download(agendaExportUrl(projectId), agendaExportName(projectId)), [download]);
}
