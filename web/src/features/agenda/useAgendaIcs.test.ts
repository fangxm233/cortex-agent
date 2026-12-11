import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/desktop-config', () => ({ apiBase: () => 'https://cortex.example' }));
vi.mock('@/lib/zoned-time', async () => ({
  ...(await vi.importActual<typeof import('@/lib/zoned-time')>('@/lib/zoned-time')),
  deviceTimeZone: () => 'America/Denver',
}));

const { agendaExportName, agendaExportUrl } = await import('./useAgendaIcs');

describe('ICS export link', () => {
  it('scopes the download to the project filter', () => {
    expect(agendaExportUrl()).toBe('https://cortex.example/api/agenda/export.ics');
    expect(agendaExportUrl('robot arm')).toBe('https://cortex.example/api/agenda/export.ics?projectId=robot+arm');
  });

  it('names the file the way the server does, dated by the device day', () => {
    const evening = Date.parse('2026-12-12T03:00:00Z'); // Dec 11, 20:00 in Denver
    expect(agendaExportName(undefined, evening)).toBe('cortex-agenda-20261211.ics');
    expect(agendaExportName('robot arm/v2', evening)).toBe('cortex-agenda-robot-arm-v2-20261211.ics');
  });
});
