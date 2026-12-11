import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { AgendaOccurrenceInfo } from './agenda-types';

vi.mock('@/i18n', async () => {
  const actual = await vi.importActual<typeof import('@/i18n')>('@/i18n');
  const vocab = () => actual.pickVocab('en');
  return { ...actual, useLang: () => 'en', useLangOptional: () => 'en', useVocab: vocab, useVocabOptional: vocab };
});

const { AgendaChip } = await import('./AgendaOccurrence');

function occ(over: Partial<AgendaOccurrenceInfo> = {}): AgendaOccurrenceInfo {
  return {
    itemId: 'ag_1', occurrence: '2026-12-15', kind: 'deadline', title: 'Report', allDay: false, timezone: 'UTC',
    start: '2026-12-15T17:00', startAt: Date.parse('2026-12-15T17:00:00Z'), status: 'open', repeating: false, overdue: false, ...over,
  };
}

function chip(o: AgendaOccurrenceInfo, withToggle = true) {
  const onOpen = vi.fn();
  const onToggleDone = vi.fn();
  let root!: ReactTestRenderer;
  act(() => { root = create(<AgendaChip o={o} displayZone="UTC" onOpen={onOpen} onToggleDone={withToggle ? onToggleDone : undefined} />); });
  const toggle = root.root.findAll((node) => node.type === 'button' && node.props['data-agenda-chip-done'] !== undefined);
  const container = root.root.find((node) => node.type === 'div' && node.props['data-agenda-chip'] !== undefined);
  return { onOpen, onToggleDone, toggle, container };
}

const click = () => ({ stopPropagation: vi.fn() });

describe('month chip done toggle', () => {
  it('flips a deadline without opening it', () => {
    const { onOpen, onToggleDone, toggle } = chip(occ());
    expect(toggle).toHaveLength(1);
    expect(toggle[0].props['aria-label']).toBe('Mark done');
    expect(toggle[0].props['aria-checked']).toBe(false);
    const event = click();
    act(() => toggle[0].props.onClick(event));
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(onToggleDone).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'ag_1' }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('names the way back on a done deadline, and the rest of the chip still opens it', () => {
    const { onOpen, toggle, container } = chip(occ({ status: 'done' }));
    expect(toggle[0].props['aria-label']).toBe('Mark not done');
    expect(toggle[0].props['aria-checked']).toBe(true);
    act(() => container.props.onClick(click()));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('leaves events, and chips without a handler, with the plain mark', () => {
    expect(chip(occ({ kind: 'event' })).toggle).toHaveLength(0);
    expect(chip(occ(), false).toggle).toHaveLength(0);
  });
});
