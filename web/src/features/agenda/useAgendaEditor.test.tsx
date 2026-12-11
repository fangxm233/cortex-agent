import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { AgendaItemInfo, AgendaOccurrenceInfo } from './agenda-types';
import type { AgendaMutations } from './useAgendaResource';

vi.mock('@/i18n', async () => {
  const actual = await vi.importActual<typeof import('@/i18n')>('@/i18n');
  const vocab = () => actual.pickVocab('en');
  return { ...actual, useLang: () => 'en', useLangOptional: () => 'en', useVocab: vocab, useVocabOptional: vocab };
});

const { useAgendaEditor } = await import('./useAgendaEditor');
type Editor = ReturnType<typeof useAgendaEditor>;

const series: AgendaItemInfo = {
  id: 'ag_w', kind: 'deadline', title: 'Weekly report', allDay: false, start: '2026-12-01T17:00', timezone: 'UTC',
  reminders: [], status: 'open', repeat: { freq: 'weekly', interval: 1 }, createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0,
};
const occurrence: AgendaOccurrenceInfo = {
  itemId: 'ag_w', occurrence: '2026-12-15', kind: 'deadline', title: 'Weekly report', allDay: false, timezone: 'UTC',
  start: '2026-12-15T17:00', startAt: Date.parse('2026-12-15T17:00:00Z'), status: 'open', repeating: true, overdue: false,
};

function harness() {
  const update = vi.fn(async () => series);
  const mutations = { add: vi.fn(), update, remove: vi.fn(), updateSettings: vi.fn(), pending: false } as unknown as AgendaMutations;
  const editor: { current: Editor | null } = { current: null };
  function Probe() {
    editor.current = useAgendaEditor({ displayZone: 'UTC', mutations, onError: vi.fn() });
    return null;
  }
  act(() => { create(<Probe />); });
  return { editor, update };
}

describe('editor done button', () => {
  it('flips the opened occurrence at once, without a scope prompt, and shows the new state', async () => {
    const { editor, update } = harness();
    act(() => editor.current!.open({ mode: 'edit', item: series, occurrence }));
    expect(editor.current!.doneSubject?.status).toBe('open');
    await act(async () => { await editor.current!.toggleDone(); });
    expect(update).toHaveBeenCalledWith({ id: 'ag_w', occurrence: '2026-12-15', scope: 'this', patch: { status: 'done' } });
    expect(editor.current!.state?.prompt).toBeNull();
    expect(editor.current!.doneSubject?.status).toBe('done');
    expect(editor.current!.state?.target).toMatchObject({ mode: 'edit', occurrence: { status: 'done' } });
  });

  it('has no done button for an event', () => {
    const { editor } = harness();
    act(() => editor.current!.open({ mode: 'edit', item: { ...series, kind: 'event', repeat: undefined } }));
    expect(editor.current!.doneSubject).toBeNull();
  });
});
