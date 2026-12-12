import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import type { AgendaReminderFired } from './agenda-types';
import { catchUpReminders, createReminderLedger, parseReminder, reminderMessage } from './agenda-reminder-vm';

const en = pickVocab('en');
const zh = pickVocab('zh');

function fired(over: Partial<AgendaReminderFired> = {}): AgendaReminderFired {
  return {
    id: 'ag_1@2026-12-14:1797267600000:30', itemId: 'ag_1', occurrence: '2026-12-14', kind: 'event', title: 'Group meeting',
    timezone: 'America/Denver', start: '2026-12-14T10:00', anchorAt: Date.parse('2026-12-14T17:00:00Z'),
    firedAt: Date.parse('2026-12-14T16:30:00Z'), minutesBefore: 30, ...over,
  };
}

describe('event reminder', () => {
  it('says how soon, at what clock and where; at the time, now', () => {
    expect(reminderMessage(fired({ location: 'Room 4' }), 'America/Denver', en)).toEqual({ title: 'Group meeting', body: 'In 30 min · 10:00 · Room 4' });
    expect(reminderMessage(fired({ minutesBefore: 15 }), 'America/Denver', zh).body).toBe('15 分钟后 · 10:00');
    expect(reminderMessage(fired({ minutesBefore: 0 }), 'America/Denver', zh).body).toBe('现在 · 10:00');
    expect(reminderMessage(fired({ minutesBefore: 120 }), 'America/Denver', en).body).toBe('In 2 hours · 10:00');
  });

  it('dates the clock a day or more ahead', () => {
    expect(reminderMessage(fired({ minutesBefore: 3 * 1440 }), 'America/Denver', zh).body).toBe('还有 3 天 · 12月14日 10:00');
    expect(reminderMessage(fired({ minutesBefore: 1440 }), 'America/Denver', en).body).toBe('In 1 day · Dec 14 10:00');
  });

  it('names an all-day item\'s day: today, tomorrow, or how many days off', () => {
    const day = fired({ start: '2026-12-14', anchorAt: Date.parse('2026-12-14T16:00:00Z') });
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-14T16:00:00Z') }, 'America/Denver', zh).body).toBe('今天');
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-13T16:00:00Z') }, 'America/Denver', en).body).toBe('Tomorrow');
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-11T16:00:00Z') }, 'America/Denver', zh).body).toBe('还有 3 天 · 12月14日');
  });
});

describe('task reminder', () => {
  const due = fired({ kind: 'task', title: 'AAAI camera-ready', timezone: 'Etc/GMT+12', start: '2026-12-14T23:59', anchorAt: Date.parse('2026-12-15T11:59:00Z'), minutesBefore: 1440 });

  it('says when it is due, in the reader\'s clock with the task\'s own zone after it', () => {
    expect(reminderMessage(due, 'America/Denver', zh).body).toBe('还有 1 天截止 · 12月15日 04:59 (23:59 AoE)');
    expect(reminderMessage(due, 'America/Denver', en).body).toBe('Due in 1 day · Dec 15 04:59 (23:59 AoE)');
    expect(reminderMessage({ ...due, minutesBefore: 120 }, 'America/Denver', zh).body).toBe('还有 2 小时截止 · 04:59 (23:59 AoE)');
    expect(reminderMessage({ ...due, minutesBefore: 0 }, 'America/Denver', zh).body).toBe('现在截止');
    expect(reminderMessage({ ...due, minutesBefore: 0, location: 'OpenReview' }, 'Etc/GMT+12', en).body).toBe('Due now · OpenReview');
  });

  it('words an all-day task by the day it is due', () => {
    const day = fired({ kind: 'task', start: '2026-12-14', anchorAt: Date.parse('2026-12-14T16:00:00Z') });
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-14T16:00:00Z') }, 'America/Denver', zh).body).toBe('今天截止');
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-13T16:00:00Z') }, 'America/Denver', en).body).toBe('Due tomorrow');
    expect(reminderMessage({ ...day, firedAt: Date.parse('2026-12-08T16:00:00Z') }, 'America/Denver', zh).body).toBe('还有 6 天截止 · 12月14日');
  });
});

describe('reminder guards', () => {
  it('rejects malformed payloads', () => {
    expect(parseReminder(fired())).toMatchObject({ itemId: 'ag_1' });
    expect(parseReminder({ ...fired(), id: '' })).toBeNull();
    expect(parseReminder({ type: 'agenda.reminder' })).toBeNull();
    expect(parseReminder(null)).toBeNull();
  });

  it('admits each id once, forgetting the oldest past its limit', () => {
    const ledger = createReminderLedger(2);
    expect(ledger.admit('a')).toBe(true);
    expect(ledger.admit('a')).toBe(false);
    ledger.admit('b');
    ledger.admit('c');
    expect(ledger.admit('a')).toBe(true);
  });

  it('replays only recent reminders fired after the last one seen', () => {
    const now = Date.parse('2026-12-14T16:35:00Z');
    const list = [fired({ id: 'old', firedAt: now - 11 * 60_000 }), fired({ id: 'seen', firedAt: now - 9 * 60_000 }), fired({ id: 'new', firedAt: now - 60_000 })];
    expect(catchUpReminders(list, now - 9 * 60_000, now).map((f) => f.id)).toEqual(['new']);
  });
});
