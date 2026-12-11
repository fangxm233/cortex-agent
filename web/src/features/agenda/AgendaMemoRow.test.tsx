import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { AgendaItemInfo } from './agenda-types';

vi.mock('@/i18n', async () => {
  const actual = await vi.importActual<typeof import('@/i18n')>('@/i18n');
  const vocab = () => actual.pickVocab('en');
  return { ...actual, useLang: () => 'en', useLangOptional: () => 'en', useVocab: vocab, useVocabOptional: vocab };
});

const { AgendaMemoRow } = await import('./AgendaMemoView');

function memo(over: Partial<AgendaItemInfo> = {}): AgendaItemInfo {
  return {
    id: 'ag_m', kind: 'memo', title: 'Order lidar mount', allDay: false, reminders: [], status: 'open', notes: '\nTwo of them\nfrom the usual shop',
    createdBy: { type: 'user' }, createdAt: 0, updatedAt: 0, ...over,
  };
}

function row(m: AgendaItemInfo) {
  const onOpen = vi.fn();
  const onToggle = vi.fn();
  let root!: ReactTestRenderer;
  act(() => { root = create(<AgendaMemoRow memo={m} onOpen={onOpen} onToggle={onToggle} />); });
  const box = root.root.find((node) => node.type === 'button' && node.props.role === 'checkbox');
  const container = root.root.find((node) => node.type === 'div' && node.props['data-agenda-memo'] === m.id);
  const text = (node = root.root): string => node.children.map((c) => (typeof c === 'string' ? c : text(c))).join('');
  return { onOpen, onToggle, box, container, text: text() };
}

describe('memo row', () => {
  it('marks the memo done from its box without opening it', () => {
    const { onOpen, onToggle, box, text } = row(memo());
    expect(box.props['aria-label']).toBe('Mark done');
    expect(box.props['aria-checked']).toBe(false);
    expect(text).toContain('Two of them');
    const event = { stopPropagation: vi.fn() };
    act(() => box.props.onClick(event));
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'ag_m' }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('offers the way back on a done memo, and the rest of the row opens it', () => {
    const { onOpen, box, container } = row(memo({ status: 'done', notes: undefined }));
    expect(box.props['aria-label']).toBe('Mark not done');
    expect(box.props['aria-checked']).toBe(true);
    act(() => container.props.onClick());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
