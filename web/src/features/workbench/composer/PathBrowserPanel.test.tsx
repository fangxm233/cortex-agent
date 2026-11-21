import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { LangProvider } from '@/i18n';
import type { PathBrowser } from '@/features/session/composer/usePathBrowser';
import type { PathSuggestion } from '@/features/session/composer/path-picker';
import { PathBrowserView } from './PathBrowserPanel';

const ROWS: PathSuggestion[] = [
  { key: 'entry:nimbus', kind: 'dir', label: 'nimbus', pick: { path: '/srv/nimbus', kind: 'dir' }, enter: '~/nimbus/' },
  { key: 'entry:notes.md', kind: 'file', label: 'notes.md', pick: { path: '/srv/notes.md', kind: 'file' } },
];

function browser(overrides: Partial<PathBrowser> = {}): PathBrowser {
  return {
    device: undefined, devices: ['gpu-box'], setDevice: vi.fn(), input: '~/', setInput: vi.fn(),
    rows: ROWS, listing: { path: '/srv', parent: '/', entries: [], truncated: false },
    loading: false, error: null, open: vi.fn(), up: vi.fn(),
    pick: vi.fn((row?: PathSuggestion) => row?.pick ?? { path: '/srv', kind: 'dir' as const }),
    ...overrides,
  };
}

let renderer: ReactTestRenderer;
afterEach(() => act(() => renderer?.unmount()));

function mount(state: PathBrowser, mode: 'insert' | 'add' = 'insert', onPick = vi.fn()) {
  act(() => { renderer = create(<LangProvider><PathBrowserView browser={state} mode={mode} onPick={onPick} /></LangProvider>); });
  return onPick;
}

const rowButton = (label: string) => renderer.root.findByProps({ 'data-browser-row': label }).findAllByType('button')[0];

describe('PathBrowserView', () => {
  it('opens a folder on click and takes a file or any row from its trailing +', () => {
    const state = browser();
    const onPick = mount(state);
    act(() => rowButton('nimbus').props.onClick());
    expect(state.open).toHaveBeenCalledWith(ROWS[0]);
    expect(onPick).not.toHaveBeenCalled();
    act(() => rowButton('notes.md').props.onClick());
    expect(onPick).toHaveBeenLastCalledWith({ path: '/srv/notes.md', kind: 'file' });
    const take = renderer.root.findByProps({ 'data-browser-take': 'nimbus' });
    expect(take.props['aria-label']).toBe('Insert');
    act(() => take.props.onClick());
    expect(onPick).toHaveBeenLastCalledWith({ path: '/srv/nimbus', kind: 'dir' });
  });

  it('takes the folder shown, climbs to the parent, and opens the first match on Enter', () => {
    const state = browser();
    const onPick = mount(state, 'add');
    const takeFolder = renderer.root.findByProps({ 'data-action': 'take-folder' });
    expect(takeFolder.props.children).toBe('Add current folder');
    act(() => takeFolder.props.onClick());
    expect(onPick).toHaveBeenCalledWith({ path: '/srv', kind: 'dir' });
    act(() => renderer.root.findByProps({ 'data-action': 'parent' }).props.onClick());
    expect(state.up).toHaveBeenCalled();
    const field = renderer.root.findByProps({ 'data-path-input': true });
    expect(field.props.style.font).toContain('Mono');
    act(() => field.props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() }));
    expect(state.open).toHaveBeenCalledWith(ROWS[0]);
    act(() => field.props.onChange({ target: { value: 'gpu-box:/data' } }));
    expect(state.setInput).toHaveBeenCalledWith('gpu-box:/data');
  });

  it('switches among the server and the online devices', () => {
    const state = browser();
    mount(state);
    const trigger = renderer.root.findByProps({ 'data-path-device': '' });
    expect(trigger.props.children[0]).toBe('Server');
    act(() => trigger.props.onClick());
    const options = renderer.root.findAll((node) => node.type === 'button' && node.props['data-path-device-option'] !== undefined);
    expect(options.map((node) => node.props.children)).toEqual(['Server', 'gpu-box']);
    act(() => options[1].props.onClick());
    expect(state.setDevice).toHaveBeenCalledWith('gpu-box');
  });

  it('shows a listing failure inline and an empty folder as such', () => {
    mount(browser({ rows: [], listing: null, error: 'device gpu-box is offline' }));
    expect(renderer.root.findByProps({ 'data-browser-status': 'error' }).props.children)
      .toEqual(['Can’t open this folder', ' · ', 'device gpu-box is offline']);
    expect(renderer.root.findByProps({ 'data-action': 'take-folder' }).props.disabled).toBe(true);
    act(() => renderer.update(<LangProvider><PathBrowserView browser={browser({ rows: [] })} mode="insert" onPick={vi.fn()} /></LangProvider>));
    expect(renderer.root.findByProps({ 'data-browser-status': 'note' }).props.children).toBe('Empty folder');
  });
});
