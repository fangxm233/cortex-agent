import { describe, expect, test } from 'vitest';
import { timed, timedDrafts } from './_timed.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgendaFile } from '../../../src/core/types/agenda.js';
import { setLocale } from '../../../src/core/i18n.js';
import { createAgendaService, type AgendaServiceDeps } from '../../../src/domain/agenda/agenda-service.js';
import { createAgendaIcs } from '../../../src/domain/agenda/agenda-ics.js';
import { AgendaError } from '../../../src/domain/agenda/agenda-validate.js';
import { reminderText } from '../../../src/domain/agenda/agenda-text.js';
import { serializeIcs } from '../../../src/domain/agenda/ics-export.js';
import { parseIcs } from '../../../src/domain/agenda/ics-import.js';
import { AgendaRepo } from '../../../src/store/agenda-repo.js';

const UTC = 'UTC';
const NOW = Date.parse('2026-12-11T17:00:00Z');
const by = { createdBy: { type: 'user' as const } };

function harness() {
  let data: AgendaFile = {
    items: [], recentFired: [],
    settings: { defaultTimezone: UTC, defaultReminders: { event: [15], deadline: [1440, 120], milestone: [0] }, imReminders: true },
  };
  let ids = 0;
  const deps: AgendaServiceDeps = {
    repo: { read: async () => data, mutate: async (fn) => { const { next, result } = fn(structuredClone(data)); data = next; return result; } },
    publish: () => {}, now: () => NOW, newId: () => `ag_ms${String(++ids).padStart(6, '0')}`, projectExists: () => true,
  };
  return { service: createAgendaService(deps), ics: createAgendaIcs(deps), data: () => data };
}

async function code(p: Promise<unknown>): Promise<string | null> {
  const err = await p.then(() => null, (e) => e);
  return err instanceof AgendaError ? err.code : null;
}

describe('milestone validation', () => {
  test('takes the milestone default reminders; no end; no done', async () => {
    const h = harness();
    const m = timed(await h.service.add({ kind: 'milestone', title: 'RSS results', start: '2026-12-14' }, by));
    expect(m).toMatchObject({ kind: 'milestone', allDay: true, reminders: [0], status: 'open' });
    expect(await code(h.service.add({ kind: 'milestone', title: 'x', start: '2026-12-14T10:00', end: '2026-12-14T11:00' }, by))).toBe('invalid-args');
    expect(await code(h.service.update(m.id, { patch: { status: 'done' } }))).toBe('invalid-args');
    expect(await code(h.service.update(m.id, { patch: { end: '2026-12-15' } }))).toBe('invalid-args');
  });

  test('switching an event with an end to a milestone drops the end', async () => {
    const h = harness();
    const ev = timed(await h.service.add({ kind: 'event', title: 'Talk', start: '2026-12-14T10:00', end: '2026-12-14T11:00' }, by));
    const m = timed(await h.service.update(ev.id, { patch: { kind: 'milestone' } }));
    expect(m.kind).toBe('milestone');
    expect(m.end).toBeUndefined();
    expect(m.endAt).toBeUndefined();
  });

  test('a repeating milestone refuses done on an occurrence too', async () => {
    const h = harness();
    const m = timed(await h.service.add({ kind: 'milestone', title: 'Release', start: '2026-12-14', repeat: { freq: 'monthly', interval: 1 } }, by));
    expect(await code(h.service.update(m.id, { occurrence: '2026-12-14', patch: { status: 'done' } }))).toBe('invalid-args');
  });

  test('a past milestone is never overdue', async () => {
    const h = harness();
    await h.service.add({ kind: 'milestone', title: 'Opened', start: '2026-12-01T12:00' }, by);
    const list = await h.service.list({ from: Date.parse('2026-11-30T00:00:00Z'), to: Date.parse('2026-12-02T00:00:00Z') });
    expect(list.overdue).toEqual([]);
    expect(list.occurrences.map(o => [o.kind, o.overdue])).toEqual([['milestone', false]]);
  });

  test('settings accept a milestone reminder list', async () => {
    const h = harness();
    const s = await h.service.updateSettings({ defaultReminders: { milestone: [1440, 0] } });
    expect(s.defaultReminders).toEqual({ event: [15], deadline: [1440, 120], milestone: [1440, 0] });
  });
});

describe('migrate', () => {
  test('fills the milestone default reminders into an existing file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenda-ms-'));
    try {
      const file = path.join(dir, 'agenda.json');
      fs.writeFileSync(file, JSON.stringify({
        items: [], recentFired: [],
        settings: { defaultTimezone: 'Asia/Tokyo', defaultReminders: { event: [30], deadline: [60] }, imReminders: false },
      }));
      const data = await new AgendaRepo({ filePath: file, timeZone: () => UTC }).read();
      expect(data.settings).toEqual({ defaultTimezone: 'Asia/Tokyo', defaultReminders: { event: [30], deadline: [60], milestone: [0] }, imReminders: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('milestone reminder wording', () => {
  const base = { itemId: 'ag_ms000001', occurrence: '2026-12-14', kind: 'milestone' as const, title: 'RSS results', timezone: 'Etc/GMT+12' };

  test('en: in N, today, now', () => {
    setLocale('en');
    expect(reminderText({ ...base, start: '2026-12-14', minutesBefore: 3 * 1440 })).toBe('[Agenda reminder] In 3 days · RSS results (2026-12-14 AoE). Item ag_ms000001@2026-12-14.');
    expect(reminderText({ ...base, start: '2026-12-14', minutesBefore: 0 })).toBe('[Agenda reminder] Today · RSS results (2026-12-14 AoE). Item ag_ms000001@2026-12-14.');
    expect(reminderText({ ...base, start: '2026-12-14T12:00', minutesBefore: 0 })).toBe('[Agenda reminder] Now · RSS results (2026-12-14 12:00 AoE). Item ag_ms000001@2026-12-14.');
  });

  test('zh', () => {
    setLocale('zh');
    expect(reminderText({ ...base, start: '2026-12-14', minutesBefore: 3 * 1440 })).toBe('[日程提醒] 还有 3 天 · RSS results（2026-12-14 AoE）。条目 ag_ms000001@2026-12-14。');
    expect(reminderText({ ...base, start: '2026-12-14', minutesBefore: 0 })).toBe('[日程提醒] 今天 · RSS results（2026-12-14 AoE）。条目 ag_ms000001@2026-12-14。');
    expect(reminderText({ ...base, start: '2026-12-14T12:00', minutesBefore: 0 })).toBe('[日程提醒] 现在 · RSS results（2026-12-14 12:00 AoE）。条目 ag_ms000001@2026-12-14。');
    setLocale('en');
  });

  test('event and deadline wording is unchanged', () => {
    setLocale('en');
    expect(reminderText({ ...base, kind: 'event', start: '2026-12-14T12:00', minutesBefore: 30, timezone: UTC })).toContain('"RSS results" starts in 30 minutes');
  });
});

describe('milestone ICS', () => {
  test('exports a zero-length VEVENT marked milestone and round-trips', async () => {
    const h = harness();
    await h.service.add({ kind: 'milestone', title: 'Results', start: '2026-12-14T12:00', reminders: [1440] }, by);
    await h.service.add({ kind: 'milestone', title: 'Opening', start: '2026-12-20' }, by);
    const text = serializeIcs(h.data().items, NOW);
    expect(text).toContain('DTSTART:20261214T120000Z\r\nDTEND:20261214T120000Z');
    expect(text).toContain('DTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261221');
    expect(text.match(/X-CORTEX-KIND:milestone/g)).toHaveLength(2);
    const drafts = timedDrafts(parseIcs(text, { defaultTimezone: UTC, now: NOW, onlyFuture: false }).drafts);
    expect(drafts.map(d => [d.kind, d.start, d.end, d.allDay, d.reminders])).toEqual([
      ['milestone', '2026-12-14T12:00', undefined, false, [1440]],
      ['milestone', '2026-12-20', undefined, true, [0]],
    ]);
  });

  test('a foreign zero-length event stays an event; import counts milestones', async () => {
    const foreign = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:f1', 'SUMMARY:Point', 'DTSTART:20261214T120000Z', 'DTEND:20261214T120000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    expect(parseIcs(foreign, { defaultTimezone: UTC, now: NOW, onlyFuture: false }).drafts[0].kind).toBe('event');
    const h = harness();
    const text = serializeIcs([{ ...(await h.service.add({ kind: 'milestone', title: 'M', start: '2026-12-14' }, by)), id: 'ag_other01' }], NOW);
    const result = await harness().ics.importIcs({ text, dryRun: true });
    expect(result).toMatchObject({ created: 1, events: 0, deadlines: 0, milestones: 1 });
  });
});
