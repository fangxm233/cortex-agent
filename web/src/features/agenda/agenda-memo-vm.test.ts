import { describe, expect, it } from 'vitest';
import type { AgendaItemInfo } from './agenda-types';
import { memoExcerpt, memoSections, quickMemoInput } from './agenda-memo-vm';

function memo(id: string, over: Partial<AgendaItemInfo> = {}): AgendaItemInfo {
  return {
    id, kind: 'memo', title: id, reminders: [], status: 'open', createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0, ...over,
  } as AgendaItemInfo;
}

describe('memo list', () => {
  it('groups open memos by project, no project first, newest on top; done ones apart, latest done first', () => {
    const list = [
      memo('a', { createdAt: 1 }), memo('b', { projectId: 'robot-arm', createdAt: 5 }), memo('c', { createdAt: 3 }),
      memo('d', { projectId: 'atlas', createdAt: 2 }), memo('e', { projectId: 'atlas', status: 'done', completedAt: 9 }),
      memo('f', { status: 'done', completedAt: 12, createdAt: 20 }), memo('g', { projectId: 'atlas', createdAt: 8 }),
    ];
    const sections = memoSections(list);
    expect(sections.groups.map((g) => [g.key, g.projectId, g.memos.map((m) => m.id).join()])).toEqual([
      ['', undefined, 'c,a'], ['atlas', 'atlas', 'g,d'], ['robot-arm', 'robot-arm', 'b'],
    ]);
    expect(sections.done.map((m) => m.id)).toEqual(['f', 'e']);
    expect(memoSections([])).toEqual({ groups: [], done: [] });
  });

  it('maps quick-add text and the project filter to a memo', () => {
    expect(quickMemoInput('  Buy tape ', '')).toEqual({ kind: 'memo', title: 'Buy tape' });
    expect(quickMemoInput('Buy tape', 'atlas')).toEqual({ kind: 'memo', title: 'Buy tape', projectId: 'atlas' });
    expect(quickMemoInput('   ', 'atlas')).toBeNull();
    expect(quickMemoInput('x'.repeat(250), '')!.title).toHaveLength(200);
  });

  it('shows the first line of the notes', () => {
    expect(memoExcerpt('\n  first line  \nsecond')).toBe('first line');
    expect(memoExcerpt(undefined)).toBe('');
  });
});
