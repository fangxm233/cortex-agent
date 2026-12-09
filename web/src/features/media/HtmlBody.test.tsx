import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HtmlBody } from './HtmlBody';
import { useWorkspaceText } from './useWorkspaceText';
import { VIEW_AUTORUN_LIMIT } from './view-weight';

vi.mock('./useWorkspaceText', () => ({ useWorkspaceText: vi.fn() }));
vi.mock('@/theme', () => ({ useTheme: () => 'light' }));
const workspaceText = vi.mocked(useWorkspaceText);
const item = { kind: 'html' as const, name: 'chart', path: 'workspace/views/chart.html' };
let view: ReactTestRenderer;

function render(html: string, holdHeavy: boolean): void {
  // The frame's height listener; the tests run without a DOM.
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  workspaceText.mockReturnValue({ text: html, state: 'ok' });
  act(() => { view = create(<HtmlBody item={item} mode="inline" holdHeavy={holdHeavy} />); });
}

const frames = (): number => view.root.findAllByType('iframe').length;

afterEach(() => {
  act(() => view?.unmount());
  vi.unstubAllGlobals();
});

describe('HtmlBody holdHeavy', () => {
  const heavy = `<div>${'x'.repeat(VIEW_AUTORUN_LIMIT)}</div>`;

  it('runs a light view at once', () => {
    render('<div>mock</div>', true);
    expect(frames()).toBe(1);
  });

  it('holds a heavy view behind a tap, then runs it', () => {
    render(heavy, true);
    expect(frames()).toBe(0);
    act(() => view.root.findByProps({ role: 'button' }).props.onClick());
    expect(frames()).toBe(1);
  });

  it('runs a heavy view at once where nothing asks to hold it', () => {
    render(heavy, false);
    expect(frames()).toBe(1);
  });
});
