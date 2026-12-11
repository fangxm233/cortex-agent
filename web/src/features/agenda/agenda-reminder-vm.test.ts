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

describe('reminder message', () => {
  it('says how soon, at what clock and where', () => {
    expect(reminderMessage(fired({ location: 'Room 4' }), 'America/Denver', en, 'en'))
      .toEqual({ title: 'Group meeting', body: 'Starts in 30m · 10:00 · Room 4' });
    expect(reminderMessage(fired({ minutesBefore: 0 }), 'America/Denver', zh, 'zh').body).toBe('现在开始 · 10:00');
  });

  it('words deadlines and shows the item zone when the reader is elsewhere', () => {
    const due = fired({ kind: 'deadline', timezone: 'Etc/GMT+12', start: '2026-12-04T23:59', anchorAt: Date.parse('2026-12-05T11:59:00Z'), minutesBefore: 1440 });
    expect(reminderMessage(due, 'America/Denver', en, 'en').body).toBe('Due in 1d · 04:59 (23:59 AoE)');
    expect(reminderMessage({ ...due, minutesBefore: 0 }, 'America/Denver', zh, 'zh').body).toBe('现在截止 · 04:59 (23:59 AoE)');
  });

  it('dates an all-day item instead of giving its 09:00 anchor', () => {
    expect(reminderMessage(fired({ start: '2026-12-14', minutesBefore: 60 }), 'America/Denver', en, 'en').body)
      .toBe('Starts in 1h · Mon, Dec 14');
  });
});

describe('milestone reminder', () => {
  const results = fired({ kind: 'milestone', title: 'RSS results', minutesBefore: 3 * 1440 });

  it('words a milestone neutrally: in so long, now, or today', () => {
    expect(reminderMessage(results, 'America/Denver', en, 'en').body).toBe('In 3d · 10:00');
    expect(reminderMessage(results, 'America/Denver', zh, 'zh').body).toBe('还有 3天 · 10:00');
    expect(reminderMessage({ ...results, minutesBefore: 0 }, 'America/Denver', en, 'en').body).toBe('Now · 10:00');
    expect(reminderMessage({ ...results, start: '2026-12-14', minutesBefore: 0 }, 'America/Denver', zh, 'zh').body).toBe('今天 · 12月14日 周一');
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
