import { describe, expect, test } from 'vitest';
import type { AgendaFile } from '../../../src/core/types/agenda.js';
import { createAgendaService, type AgendaServiceDeps } from '../../../src/domain/agenda/agenda-service.js';
import { createAgendaIcs } from '../../../src/domain/agenda/agenda-ics.js';
import { createUiService, redactMutationAuditArgs } from '../../../src/domain/ui-service/ui-service.js';
import type { UiServiceDeps } from '../../../src/domain/ui-service/types.js';
import { mutateInputSchemas } from '../../../src/domain/ui-service/input-schemas.js';
import { EventBus } from '../../../src/events/index.js';

function setup() {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: 'UTC', defaultReminders: { event: [15], deadline: [1440], milestone: [0] }, imReminders: true },
  };
  const serviceDeps: AgendaServiceDeps = {
    repo: { read: async () => data, mutate: async (fn) => { const { next, result } = fn(structuredClone(data)); data = next; return result; } },
    publish: () => {}, now: () => Date.parse('2026-12-11T00:00:00Z'), newId: () => 'ag_ui000001', projectExists: () => true,
  };
  const deps = {
    bus: new EventBus(),
    agenda: createAgendaService(serviceDeps),
    agendaIcs: { ics: createAgendaIcs(serviceDeps) },
    sessionStore: { getById: async (id: string) => (id === 's-1' ? { label: 'Paper sprint' } : null) },
  } as unknown as UiServiceDeps;
  return createUiService(deps);
}

describe('agenda.* through the ui-service', () => {
  test('add → get → list, with the wake session titled', async () => {
    const ui = setup();
    const added = await ui.mutate('agenda.add', { kind: 'event', title: 'Sync', start: '2026-12-14T10:00' });
    expect(added).toMatchObject({ ok: true, data: { id: 'ag_ui000001', reminders: [15] } });
    expect(added.ok && 'reminderState' in added.data).toBe(false);
    const got = await ui.query('agenda.get', { id: 'ag_ui000001' });
    expect(got).toMatchObject({ ok: true, data: { title: 'Sync' } });
    const list = await ui.query('agenda.list', { from: Date.parse('2026-12-13T00:00:00Z'), to: Date.parse('2026-12-15T00:00:00Z') });
    expect(list.ok && list.data.occurrences.map(o => o.occurrence)).toEqual(['2026-12-14']);
  });

  test('a memo goes in through agenda.add and comes out of agenda.memos only', async () => {
    const ui = setup();
    const added = await ui.mutate('agenda.add', { kind: 'memo', title: 'Order reagents' });
    expect(added).toMatchObject({ ok: true, data: { kind: 'memo', allDay: false, reminders: [] } });
    expect(added.ok && 'start' in added.data).toBe(false);
    const memos = await ui.query('agenda.memos', { includeDone: true });
    expect(memos.ok && memos.data.map((m) => m.title)).toEqual(['Order reagents']);
    const list = await ui.query('agenda.list', { from: 0, to: Date.parse('2027-12-31T00:00:00Z') });
    expect(list.ok && list.data.items).toEqual([]);
  });

  test('errors map to ui-service codes', async () => {
    const ui = setup();
    expect(await ui.query('agenda.get', { id: 'ag_missing1' })).toMatchObject({ ok: false, code: 'not-found' });
    expect(await ui.mutate('agenda.add', { kind: 'event', title: '', start: '2026-12-14T10:00' })).toMatchObject({ ok: false, code: 'invalid-args' });
    expect(await ui.mutate('agenda.importIcs', {})).toMatchObject({ ok: false, code: 'invalid-args' });
  });

  test('update accepts clears and null repeat on the wire', () => {
    const parsed = mutateInputSchemas['agenda.update'].parse({ id: 'x', scope: 'all', patch: { location: '', repeat: null, end: null, wake: null } });
    expect(parsed.patch).toEqual({ location: '', repeat: null, end: null, wake: null });
  });

  test('export and import round-trip through the procedures', async () => {
    const ui = setup();
    await ui.mutate('agenda.add', { kind: 'deadline', title: 'Form', start: '2026-12-20T17:00' });
    const out = await ui.query('agenda.exportIcs', {});
    expect(out).toMatchObject({ ok: true, data: { count: 1, filename: 'cortex-agenda-20261211.ics' } });
    const text = out.ok ? out.data.text : '';
    const preview = await ui.mutate('agenda.importIcs', { text, dryRun: true });
    expect(preview).toMatchObject({ ok: true, data: { dryRun: true, updated: 1, created: 0 } });
  });

  test('the mutation audit records an import file by size only', () => {
    expect(redactMutationAuditArgs('agenda.importIcs', { text: 'BEGIN:VCALENDAR', dryRun: true })).toEqual({ dryRun: true, textLength: 15 });
  });
});
