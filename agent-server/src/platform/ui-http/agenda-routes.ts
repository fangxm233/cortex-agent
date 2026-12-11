// GET /api/agenda/export.ics: the agenda export as a file download. The tRPC `agenda.exportIcs`
// returns the same text, but a shell that saves files through the OS download manager (Android)
// needs a plain GET URL. Mounted through `customRoutes`, so the auth gate runs first.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendError, sendMethodNotAllowed } from './http-json.js';
import type { CustomRouteHandler } from './ui-http-server.js';

export const AGENDA_EXPORT_PATH = '/api/agenda/export.ics';

/** The export, injected by the entry layer: platform may not import the agenda domain. */
export interface AgendaRouteDeps {
  exportIcs: (req: { projectId?: string; ids?: string[] }) => Promise<{ filename: string; text: string }>;
}

function exportQuery(req: IncomingMessage): { projectId?: string; ids?: string[] } {
  const query = new URL(req.url ?? '', 'http://localhost').searchParams;
  const projectId = query.get('projectId')?.trim() || undefined;
  const ids = query.getAll('ids').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  return { ...(projectId ? { projectId } : {}), ...(ids.length ? { ids } : {}) };
}

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function createAgendaRoutes(deps: AgendaRouteDeps): Record<string, CustomRouteHandler> {
  const exportIcs: CustomRouteHandler = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendMethodNotAllowed(res, 'GET');
    let out: { filename: string; text: string };
    try {
      out = await deps.exportIcs(exportQuery(req));
    } catch (error) {
      return sendError(res, 500, 'export-failed', (error as Error).message);
    }
    res.writeHead(200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': contentDisposition(out.filename),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : out.text);
  };
  return { [AGENDA_EXPORT_PATH]: exportIcs };
}
