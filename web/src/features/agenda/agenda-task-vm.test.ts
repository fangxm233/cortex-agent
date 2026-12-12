import { describe, expect, it } from 'vitest';
import { pickVocab } from '@/i18n';
import type { AgendaItemInfo } from './agenda-types';
import { quickTaskInput, taskDue, taskExcerpt, taskGroups, taskRelative, taskWhen } from './agenda-task-vm';

const en = pickVocab('en');
const zh = pickVocab('zh');
const DENVER = 'America/Denver';
const NOW = Date.parse('2026-12-12T19:00:00Z'); // Sat Dec 12, 12:00 in Denver

function task(id: string, over: Partial<AgendaItemInfo> = {}): AgendaItemInfo {
  return {
    id, kind: 'task', title: id, allDay: false, start: '2026-12-20T18:00', timezone: DENVER, reminders: [], status: 'open',
    createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0, ...over,
  };
}
const undated = (id: string, over: Partial<AgendaItemInfo> = {}) => task(id, { start: undefined, timezone: undefined, ...over });

describe('task groups', () => {
  it('sorts tasks into overdue, today, a week, later, no date and done', () => {
    const list = [
      task('travel', { start: '2026-12-09T17:00' }),
      task('aaai', { start: '2026-12-14T23:59', timezone: 'Etc/GMT+12' }),
      task('later', { start: '2027-02-12T23:59' }),
      task('bench', { start: '2026-12-19T18:00' }),
      task('tonight', { start: '2026-12-12T23:59' }),
      task('cleanup', { allDay: true, start: '2026-12-12' }),
      task('dock', { start: '2026-12-11', allDay: true }),
      undated('older', { createdAt: 1 }), undated('newer', { createdAt: 5 }),
      task('filed', { status: 'done', completedAt: 3 }), undated('sent', { status: 'done', completedAt: 9 }),
    ];
    const groups = taskGroups(list, NOW, DENVER);
    expect(groups.map((g) => [g.key, g.rows.map((r) => r.item.id).join()])).toEqual([
      ['overdue', 'travel,dock'], ['today', 'tonight,cleanup'], ['week', 'aaai,bench'], ['later', 'later'],
      ['undated', 'newer,older'], ['done', 'sent,filed'],
    ]);
    expect(groups[0].rows.every((r) => r.overdue)).toBe(true);
    expect(taskGroups([], NOW, DENVER)).toEqual([]);
  });

  it('takes a repeating task\'s due from its next open occurrence', () => {
    const weekly = task('weekly', { start: '2026-12-01T09:00', repeat: { freq: 'weekly', interval: 1 }, nextDue: { occurrence: '2026-12-15', startAt: Date.parse('2026-12-15T16:00:00Z') } });
    expect(taskDue(weekly, DENVER)).toMatchObject({ occurrence: '2026-12-15', wall: '2026-12-15T09:00', date: '2026-12-15' });
    expect(taskGroups([weekly], NOW, DENVER)[0].key).toBe('week');
  });
});

describe('task row text', () => {
  const rows = taskGroups([
    task('aaai', { start: '2026-12-14T23:59', timezone: 'Etc/GMT+12' }), task('travel', { start: '2026-12-09T17:00' }),
    task('tonight', { start: '2026-12-12T23:59' }), task('soon', { start: '2026-12-12T11:00' }), task('reg', { allDay: true, start: '2027-03-05' }),
  ], NOW, DENVER).flatMap((g) => g.rows);
  const row = (id: string) => rows.find((r) => r.item.id === id)!;

  it('dates the due in the task\'s own zone, naming it when it differs', () => {
    expect(taskWhen(row('aaai').due!, DENVER, zh)).toBe('12月14日 23:59 AoE');
    expect(taskWhen(row('travel').due!, DENVER, zh)).toBe('12月9日 17:00');
    expect(taskWhen(row('reg').due!, DENVER, en)).toBe('Mar 5');
  });

  it('says how far away it is, or how long overdue', () => {
    expect(taskRelative(row('aaai'), NOW, DENVER, zh, 'zh')).toBe('3 天后');
    expect(taskRelative(row('travel'), NOW, DENVER, zh, 'zh')).toBe('逾期 3 天');
    expect(taskRelative(row('soon'), NOW, DENVER, en, 'en')).toBe('overdue 1h');
    expect(taskRelative(row('tonight'), NOW, DENVER, en, 'en')).toBe('in 11h');
    expect(taskRelative({ item: undated('x'), due: null, overdue: false }, NOW, DENVER, en, 'en')).toBe('');
  });
});

describe('quick add', () => {
  it('maps the line, the project filter and a picked date to a task', () => {
    expect(quickTaskInput('  Buy tape ', '')).toEqual({ kind: 'task', title: 'Buy tape' });
    expect(quickTaskInput('Buy tape', 'atlas', { date: '2026-12-14', timeZone: DENVER })).toEqual({
      kind: 'task', title: 'Buy tape', projectId: 'atlas', start: '2026-12-14T23:59', timezone: DENVER, allDay: false,
    });
    expect(quickTaskInput('   ', 'atlas')).toBeNull();
    expect(quickTaskInput('x'.repeat(250), '')!.title).toHaveLength(200);
  });

  it('shows the first line of the notes', () => {
    expect(taskExcerpt('\n  first line  \nsecond')).toBe('first line');
    expect(taskExcerpt(undefined)).toBe('');
  });
});
