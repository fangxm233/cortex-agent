import { describe, expect, test } from 'vitest';
import type { AgendaFile, AgendaItem, AgendaDatedItem } from '../../../src/core/types/agenda.js';
import { setLocale } from '../../../src/core/i18n.js';
import { createAgendaIcs, importFromRequest } from '../../../src/domain/agenda/agenda-ics.js';
import { durationValue, serializeIcs } from '../../../src/domain/agenda/ics-export.js';
import { fetchCalendar, normalizeCalendarUrl } from '../../../src/domain/agenda/ics-fetch.js';
import { parseIcs, type IcsDatedDraft } from '../../../src/domain/agenda/ics-import.js';
import { datedDrafts } from './_dated.js';
import { escapeText, foldLine, parseComponents, unescapeText, unfold } from '../../../src/domain/agenda/ics-text.js';
import { timingOf } from '../../../src/domain/agenda/recurrence.js';

setLocale('en');
const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-11T17:00:00Z');
const OPTS = { defaultTimezone: DENVER, now: NOW, onlyFuture: false };

function item(over: Partial<AgendaDatedItem>): AgendaDatedItem {
  const base: AgendaDatedItem = {
    id: 'ag_ics00001', kind: 'event', title: 'Sync', allDay: false, start: '2026-12-14T10:00', timezone: DENVER,
    startAt: 0, reminders: [], status: 'open', createdBy: { type: 'user' }, reminderState: {}, createdAt: 0, updatedAt: 0,
    ...over,
  };
  const timing = timingOf(base, base.start, base.end);
  return { ...base, startAt: timing.startAt, ...(timing.endAt !== undefined ? { endAt: timing.endAt } : {}) };
}

/** Draft fields an item round-trips to. */
function roundTrip(items: AgendaItem[]): IcsDatedDraft[] {
  return datedDrafts(parseIcs(serializeIcs(items, NOW), OPTS).drafts);
}

const ics = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');

describe('text mechanics', () => {
  test('escaping round-trips commas, semicolons, backslashes and newlines', () => {
    const text = 'a, b; c\\d\nsecond line';
    expect(escapeText(text)).toBe('a\\, b\\; c\\\\d\\nsecond line');
    expect(unescapeText(escapeText(text))).toBe(text);
  });

  test('folding keeps every line within 75 octets and never splits a character', () => {
    const line = `SUMMARY:${'日程'.repeat(40)}`;
    const folded = foldLine(line);
    for (const part of folded.split('\r\n')) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(75);
    expect(unfold(folded)).toEqual([line]);
  });

  test('quoted parameters may hold colons', () => {
    const [cal] = parseComponents(ics('BEGIN:VEVENT', 'DTSTART;TZID="(UTC-07:00) Mountain":20261214T100000', 'END:VEVENT'));
    expect(cal.children[0].props[0]).toEqual({ name: 'DTSTART', params: { TZID: '(UTC-07:00) Mountain' }, value: '20261214T100000' });
  });

  test('durations', () => {
    expect([0, 15, 120, 1440, 1590, -540].map(durationValue)).toEqual(['PT0S', 'PT15M', 'PT2H', 'P1D', 'P1DT2H30M', '-PT9H']);
  });
});

describe('round trip', () => {
  test('a timed single event with notes, location, project and reminders', () => {
    const [d] = roundTrip([item({
      end: '2026-12-14T11:30', location: 'Room 4, East', notes: 'Agenda:\n- a; b', projectId: 'nimbus', reminders: [1440, 15],
    })]);
    expect(d).toMatchObject({
      icsUid: 'ag_ics00001@cortex', kind: 'event', title: 'Sync', allDay: false, start: '2026-12-14T10:00',
      end: '2026-12-14T11:30', timezone: DENVER, location: 'Room 4, East', notes: 'Agenda:\n- a; b',
      reminders: [1440, 15], projectHint: 'nimbus', status: 'open',
    });
  });

  test('a multi-day all-day event keeps its dates and 09:00-based reminders', () => {
    const text = serializeIcs([item({ allDay: true, start: '2026-12-20', end: '2026-12-22', reminders: [0, 1440] })], NOW);
    expect(text).toContain('DTSTART;VALUE=DATE:20261220');
    expect(text).toContain('DTEND;VALUE=DATE:20261223');
    expect(text).toContain('TRIGGER:PT9H');
    const [d] = datedDrafts(parseIcs(text, OPTS).drafts);
    expect(d).toMatchObject({ allDay: true, start: '2026-12-20', end: '2026-12-22', reminders: [1440, 0] });
  });

  test('an AoE task goes out as a UTC instant and comes back as a done task', () => {
    const text = serializeIcs([item({ kind: 'task', title: 'Paper', start: '2026-12-04T23:59', timezone: 'Etc/GMT+12', status: 'done' })], NOW);
    expect(text).toContain('DTSTART:20261205T115900Z');
    expect(text).toContain('DTEND:20261205T115900Z');
    expect(text).toContain('X-CORTEX-KIND:task\r\nX-CORTEX-STATUS:done');
    const [d] = datedDrafts(parseIcs(text, OPTS).drafts);
    expect(d).toMatchObject({ kind: 'task', status: 'done', start: '2026-12-04T23:59', timezone: 'Etc/GMT+12' });
    // Another app's UTC instant reads in the default zone.
    const foreign = parseIcs(text.replace('X-CORTEX-TZID:Etc/GMT+12\r\n', ''), OPTS).drafts[0];
    expect(foreign).toMatchObject({ start: '2026-12-05T04:59', timezone: DENVER });
  });

  test('weekly series with BYDAY, UNTIL, EXDATE and an override', () => {
    const series = item({
      end: '2026-12-14T11:00', reminders: [10],
      repeat: { freq: 'weekly', interval: 2, weekdays: [1, 3], until: '2027-03-01' },
      exdates: ['2026-12-28'],
      overrides: { '2026-12-16': { start: '2026-12-16T14:00', title: 'Moved sync' } },
    });
    const text = serializeIcs([series], NOW);
    expect(text).toContain('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20270302T065959Z');
    expect(text).toContain('EXDATE;TZID=America/Denver:20261228T100000');
    expect(text).toContain('RECURRENCE-ID;TZID=America/Denver:20261216T100000');
    const [d] = datedDrafts(parseIcs(text, OPTS).drafts);
    expect(d.repeat).toEqual({ freq: 'weekly', interval: 2, weekdays: [1, 3], until: '2027-03-01' });
    expect(d.exdates).toEqual(['2026-12-28']);
    expect(d.overrides).toEqual({ '2026-12-16': { start: '2026-12-16T14:00', end: '2026-12-16T15:00', title: 'Moved sync' } });
    expect(d.reminders).toEqual([10]);
  });

  test('count-limited monthly series', () => {
    const [d] = roundTrip([item({ repeat: { freq: 'monthly', interval: 1, count: 6 } })]);
    expect(d.repeat).toEqual({ freq: 'monthly', interval: 1, count: 6 });
  });
});

describe('foreign files', () => {
  test('Google-style export: UTC, TZID, VALARM, RECURRENCE-ID and a cancelled instance', () => {
    const text = ics(
      'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
      'BEGIN:VEVENT', 'DTSTART:20261215T180000Z', 'DTEND:20261215T190000Z', 'UID:abc123@google.com',
      'SUMMARY:Reading group', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-P0DT0H30M0S', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20261216T090000', 'DTEND;TZID=America/New_York:20261216T093000',
      'RRULE:FREQ=WEEKLY;BYDAY=WE', 'UID:standup@google.com', 'SUMMARY:Standup', 'END:VEVENT',
      'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20261223T100000', 'DTEND;TZID=America/New_York:20261223T103000',
      'RECURRENCE-ID;TZID=America/New_York:20261223T090000', 'UID:standup@google.com', 'SUMMARY:Standup (late)', 'END:VEVENT',
      'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20261230T090000', 'RECURRENCE-ID;TZID=America/New_York:20261230T090000',
      'UID:standup@google.com', 'STATUS:CANCELLED', 'SUMMARY:Standup', 'END:VEVENT',
    );
    const { drafts, total, warnings } = parseIcs(text, OPTS);
    expect(total).toBe(2);
    expect(warnings).toEqual([]);
    expect(drafts[0]).toMatchObject({ title: 'Reading group', start: '2026-12-15T11:00', end: '2026-12-15T12:00', timezone: DENVER, reminders: [30] });
    expect(drafts[1]).toMatchObject({
      title: 'Standup', timezone: 'America/New_York', start: '2026-12-16T09:00', reminders: null,
      repeat: { freq: 'weekly', interval: 1, weekdays: [3] }, exdates: ['2026-12-30'],
      overrides: { '2026-12-23': { start: '2026-12-23T10:00', end: '2026-12-23T10:30', title: 'Standup (late)' } },
    });
  });

  test('Outlook-style Windows TZID with a VTIMEZONE block', () => {
    const text = ics(
      'BEGIN:VTIMEZONE', 'TZID:Pacific Standard Time', 'BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0700',
      'TZOFFSETTO:-0800', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:040000008200E00074C5B7101A82E008', 'SUMMARY:Design review',
      'DTSTART;TZID=Pacific Standard Time:20261217T130000', 'DTEND;TZID=Pacific Standard Time:20261217T140000',
      'BEGIN:VALARM', 'TRIGGER;RELATED=START:-PT15M', 'ACTION:DISPLAY', 'END:VALARM', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:odd-zone', 'SUMMARY:Somewhere', 'DTSTART;TZID=Custom Zone 7:20261218T080000', 'END:VEVENT',
    );
    const { drafts: parsed, warnings } = parseIcs(text, OPTS);
    const drafts = datedDrafts(parsed);
    expect(drafts[0]).toMatchObject({ timezone: 'America/Los_Angeles', start: '2026-12-17T13:00', end: '2026-12-17T14:00', reminders: [15] });
    expect(drafts[1]).toMatchObject({ timezone: DENVER, start: '2026-12-18T08:00' });
    expect(warnings).toEqual(['"Somewhere": unknown time zone "Custom Zone 7"; used America/Denver']);
  });

  test('vendor-prefixed TZID paths resolve', () => {
    const text = ics('BEGIN:VEVENT', 'UID:m1', 'SUMMARY:Call', 'DTSTART;TZID=/mozilla.org/20050126_1/Europe/Berlin:20261218T080000', 'END:VEVENT');
    expect(datedDrafts(parseIcs(text, OPTS).drafts)[0].timezone).toBe('Europe/Berlin');
  });

  test('an unsupported RRULE imports the first occurrence with a warning', () => {
    const text = ics('BEGIN:VEVENT', 'UID:x1', 'SUMMARY:First Monday', 'DTSTART;TZID=America/Denver:20261207T090000', 'RRULE:FREQ=MONTHLY;BYDAY=1MO', 'END:VEVENT');
    const { drafts: parsed, warnings } = parseIcs(text, OPTS);
    const drafts = datedDrafts(parsed);
    expect(drafts[0].repeat).toBeUndefined();
    expect(drafts[0].start).toBe('2026-12-07T09:00');
    expect(warnings).toEqual(['"First Monday": repeat rule not supported (BYDAY=1MO); imported its first occurrence only']);
  });

  test('VTODO: DUE makes a dated task, COMPLETED makes it done', () => {
    const text = ics(
      'BEGIN:VTODO', 'UID:t1', 'SUMMARY:Submit form', 'DUE;VALUE=DATE:20261220', 'STATUS:COMPLETED', 'END:VTODO',
      'BEGIN:VTODO', 'UID:t2', 'SUMMARY:Review', 'DUE:20261221T000000Z', 'END:VTODO',
    );
    const drafts = datedDrafts(parseIcs(text, OPTS).drafts);
    expect(drafts.map(d => [d.kind, d.allDay, d.start, d.status])).toEqual([
      ['task', true, '2026-12-20', 'done'], ['task', false, '2026-12-20T17:00', 'open'],
    ]);
  });

  test('kind markers from older Cortex exports map to event and task', () => {
    const text = ics(
      'BEGIN:VEVENT', 'UID:k1', 'SUMMARY:Results out', 'DTSTART;VALUE=DATE:20261220', 'DTEND;VALUE=DATE:20261221', 'X-CORTEX-KIND:milestone', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:k2', 'SUMMARY:Submit', 'DTSTART:20261221T115900Z', 'DTEND:20261221T115900Z', 'X-CORTEX-KIND:deadline', 'X-CORTEX-STATUS:done', 'END:VEVENT',
      'BEGIN:VTODO', 'UID:k3', 'SUMMARY:Order parts', 'X-CORTEX-KIND:memo', 'END:VTODO',
      'BEGIN:VEVENT', 'UID:k4', 'SUMMARY:Point in time', 'DTSTART:20261222T150000Z', 'DTEND:20261222T150000Z', 'END:VEVENT',
    );
    const drafts = parseIcs(text, OPTS).drafts;
    expect(drafts.map((d) => [d.icsUid, d.kind, d.start, d.status])).toEqual([
      ['k1', 'event', '2026-12-20', 'open'], ['k2', 'task', '2026-12-21T04:59', 'done'],
      ['k3', 'task', undefined, 'open'], ['k4', 'event', '2026-12-22T08:00', 'open'],
    ]);
    expect(drafts[0]).not.toHaveProperty('end');
    expect(drafts[3]).not.toHaveProperty('end');
  });

  test('onlyFuture drops ended items and ended series but keeps open-ended ones', () => {
    const text = ics(
      'BEGIN:VEVENT', 'UID:past', 'SUMMARY:Past', 'DTSTART:20261201T100000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:ended', 'SUMMARY:Ended', 'DTSTART:20261101T100000Z', 'RRULE:FREQ=WEEKLY;COUNT=3', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:forever', 'SUMMARY:Forever', 'DTSTART:20250101T100000Z', 'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:soon', 'SUMMARY:Soon', 'DTSTART:20261212T100000Z', 'END:VEVENT',
    );
    const result = parseIcs(text, { ...OPTS, onlyFuture: true });
    expect(result.drafts.map(d => d.icsUid)).toEqual(['forever', 'soon']);
    expect(result.dropped).toBe(2);
  });

  test('limits: too many entries or too large a file', () => {
    const many = ics(...Array.from({ length: 2001 }, (_, i) => `BEGIN:VEVENT\r\nUID:u${i}\r\nDTSTART:20261212T100000Z\r\nEND:VEVENT`));
    expect(() => parseIcs(many, OPTS)).toThrow('more than 2000');
    expect(() => parseIcs('x'.repeat(5 * 1024 * 1024 + 1), OPTS)).toThrow('larger than 5 MB');
  });
});

describe('import into the store', () => {
  function harness(items: AgendaItem[] = []) {
    let data: AgendaFile = {
      items, recentFired: [],
      settings: { defaultTimezone: DENVER, defaultReminders: { event: [15], task: [1440, 120] }, imReminders: true },
    };
    let writes = 0;
    let ids = 0;
    const events: unknown[] = [];
    const icsService = createAgendaIcs({
      repo: {
        read: async () => data,
        mutate: async (fn) => { writes += 1; const { next, result } = fn(structuredClone(data)); data = next; return result; },
      },
      publish: (e) => events.push(e),
      now: () => NOW,
      newId: () => `ag_new${String(++ids).padStart(5, '0')}`,
      projectExists: (id) => id === 'nimbus',
    });
    return { icsService, data: () => data, writes: () => writes, events };
  }

  const file = ics(
    'BEGIN:VEVENT', 'UID:ag_ics00001@cortex', 'SUMMARY:Sync (edited)', 'DTSTART;TZID=America/Denver:20261214T110000', 'X-CORTEX-PROJECT:nimbus', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:new-1', 'SUMMARY:Workshop', 'DTSTART;VALUE=DATE:20261220', 'END:VEVENT',
    'BEGIN:VTODO', 'UID:new-2', 'SUMMARY:Report', 'DUE;TZID=America/Denver:20261222T170000', 'RRULE:FREQ=WEEKLY', 'END:VTODO',
  );

  test('dry run previews without writing', async () => {
    const h = harness([item({})]);
    const result = await h.icsService.importIcs({ text: file, dryRun: true });
    expect(result).toEqual(expect.objectContaining({ dryRun: true, total: 3, created: 2, updated: 1, skipped: 0, events: 2, tasks: 1, repeating: 1 }));
    expect(Object.keys(result)).not.toContain('deadlines');
    expect(result.preview.map(p => p.action)).toEqual(['update', 'create', 'create']);
    expect(h.writes()).toBe(0);
    expect(h.data().items).toHaveLength(1);
  });

  test('update on conflict replaces the matched item; defaults fill missing alarms; one change event', async () => {
    const h = harness([item({ wake: { sessionId: 's-1' } })]);
    await h.icsService.importIcs({ text: file });
    const [synced, workshop, report] = h.data().items;
    expect(synced).toMatchObject({ id: 'ag_ics00001', title: 'Sync (edited)', start: '2026-12-14T11:00', projectId: 'nimbus', wake: { sessionId: 's-1' }, icsUid: 'ag_ics00001@cortex' });
    expect(workshop).toMatchObject({ id: 'ag_new00001', allDay: true, reminders: [15], icsUid: 'new-1' });
    expect(report).toMatchObject({ kind: 'task', reminders: [1440, 120], repeat: { freq: 'weekly', interval: 1 } });
    expect(h.events).toEqual([{ type: 'agenda.changed' }]);
  });

  test('skip on conflict, a chosen project for all, and no default reminders', async () => {
    const h = harness([item({})]);
    const result = await h.icsService.importIcs({ text: file, onConflict: 'skip', projectId: null, useDefaultReminders: false });
    expect(result).toMatchObject({ created: 2, updated: 0, skipped: 1 });
    expect(h.data().items[0].title).toBe('Sync');
    expect(h.data().items[1]).toMatchObject({ reminders: [] });
    expect(h.data().items[1].projectId).toBeUndefined();
  });

  test('re-importing a file updates instead of duplicating', async () => {
    const h = harness();
    await h.icsService.importIcs({ text: file });
    const second = await h.icsService.importIcs({ text: file });
    expect(second).toMatchObject({ created: 0, updated: 3 });
    expect(h.data().items).toHaveLength(3);
  });

  test('exactly one of text or url', async () => {
    const h = harness();
    await expect(importFromRequest(h.icsService, {})).rejects.toThrow('exactly one');
    await expect(importFromRequest(h.icsService, { text: file, url: 'https://example.com/a.ics' })).rejects.toThrow('exactly one');
  });

  test('a URL is fetched through the injected fetch, webcal as https', async () => {
    const h = harness();
    const seen: string[] = [];
    const fake = async (url: string) => {
      seen.push(url);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => file };
    };
    const result = await importFromRequest(h.icsService, { url: 'webcal://calendar.example.org/feed.ics', dryRun: true }, fake);
    expect(seen).toEqual(['https://calendar.example.org/feed.ics']);
    expect(result.total).toBe(3);
  });

  test('export filters by project and ids and names the file', async () => {
    const h = harness([item({ projectId: 'nimbus' }), item({ id: 'ag_ics00002', title: 'Other' })]);
    const out = await h.icsService.exportIcs({ projectId: 'nimbus' });
    expect(out).toMatchObject({ filename: 'cortex-agenda-nimbus-20261211.ics', count: 1 });
    expect(out.text).toContain('SUMMARY:Sync');
    expect(out.text).not.toContain('SUMMARY:Other');
    expect((await h.icsService.exportIcs({ ids: ['ag_ics00002'] })).count).toBe(1);
  });
});

describe('url checks', () => {
  test('only http(s) and webcal', () => {
    expect(normalizeCalendarUrl('webcal://a.example/x.ics')).toBe('https://a.example/x.ics');
    expect(() => normalizeCalendarUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeCalendarUrl('not a url')).toThrow();
  });

  test('HTTP errors and oversize bodies are refused', async () => {
    const notFound = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '' });
    await expect(fetchCalendar('https://a.example/x.ics', notFound)).rejects.toThrow('HTTP 404');
    const huge = async () => ({ ok: true, status: 200, headers: { get: () => String(6 * 1024 * 1024) }, text: async () => '' });
    await expect(fetchCalendar('https://a.example/x.ics', huge)).rejects.toThrow('larger than 5 MB');
  });
});
