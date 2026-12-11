import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as http from 'node:http';
import { AGENDA_EXPORT_PATH, createAgendaRoutes } from '@platform/ui-http/agenda-routes.js';
import { createAuthorizer, createUiHttpHandler } from '@platform/ui-http/ui-http-server.js';
import { router } from '@domain/ui-service/trpc.js';

const TOKEN = 'route-test-token';
const requests: Array<{ projectId?: string; ids?: string[] }> = [];
let server: http.Server;
let base: string;

beforeAll(async () => {
  const handler = createUiHttpHandler({
    router: router({}),
    getToken: () => TOKEN,
    authorize: createAuthorizer({ getToken: () => TOKEN }),
    portForward: false,
    customRoutes: createAgendaRoutes({
      exportIcs: async (req) => {
        requests.push(req);
        return { filename: 'cortex-agenda-nimbus-20261211.ics', text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n' };
      },
    }),
  });
  server = http.createServer(handler.handleRequest);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe(AGENDA_EXPORT_PATH, () => {
  test('serves the export as a calendar attachment', async () => {
    const res = await fetch(`${base}${AGENDA_EXPORT_PATH}?projectId=nimbus&ids=ag_a,ag_b`, { headers: { 'x-cortex-token': TOKEN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    expect(res.headers.get('content-disposition')).toContain('attachment; filename="cortex-agenda-nimbus-20261211.ics"');
    expect(await res.text()).toBe('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    expect(requests.at(-1)).toEqual({ projectId: 'nimbus', ids: ['ag_a', 'ag_b'] });
  });

  test('without a project exports everything', async () => {
    await fetch(`${base}${AGENDA_EXPORT_PATH}`, { headers: { 'x-cortex-token': TOKEN } });
    expect(requests.at(-1)).toEqual({});
  });

  test('requires the same credential as the other API routes', async () => {
    const res = await fetch(`${base}${AGENDA_EXPORT_PATH}`);
    expect(res.status).toBe(401);
  });
});
