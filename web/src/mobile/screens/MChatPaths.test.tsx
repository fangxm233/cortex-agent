import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { LangProvider } from '@/i18n';
import type { PathSuggestion } from '@/features/session/composer/path-picker';
import type { PathBrowser } from '@/features/session/composer/usePathBrowser';
import type { PathCompletion } from '@/features/session/composer/usePathCompletion';
import type { AllowedPathsControl } from '@/features/session/composer/useAllowedPaths';
import { allowedPathKey } from '@/features/session/composer/allowed-paths';

const browserState = vi.hoisted(() => ({ current: null as PathBrowser | null }));
vi.mock('@/features/session/composer/usePathBrowser', () => ({ usePathBrowser: () => browserState.current }));
vi.mock('@/design', async (importOriginal) => {
  const React = await import('react');
  return {
    ...await importOriginal<typeof import('@/design')>(),
    MBottomSheet: ({ children }: { children: import('react').ReactNode }) => React.createElement('m-bottom-sheet', null, children),
  };
});

import { AllowedPathsSheet, MobilePathMenu, MPathBrowserBody, PathBrowserSheet } from './MChatPaths';
import { AttachMenu, ComposerTools, fullFaceFits } from './MChatComposerPresentation';

const DIR: PathSuggestion = { key: 'entry:atlas', kind: 'dir', label: 'atlas', pick: { path: '/srv/atlas', kind: 'dir' }, enter: '/srv/atlas/' };
const FILE: PathSuggestion = { key: 'entry:notes.md', kind: 'file', label: 'notes.md', pick: { path: '/srv/notes.md', kind: 'file' } };
const HOME: PathSuggestion = { key: 'device:gpu-box', kind: 'device', label: 'gpu-box:~', enter: 'gpu-box:~/' };

function completion(overrides: Partial<PathCompletion> = {}): PathCompletion {
  return {
    open: true, suggestions: [DIR, FILE, HOME], activeIndex: 0, setActiveIndex: vi.fn(), loading: false, error: null,
    track: vi.fn(), dismiss: vi.fn(), pick: vi.fn(), enter: vi.fn(), onKey: vi.fn(), apply: vi.fn(), ...overrides,
  };
}

function browser(overrides: Partial<PathBrowser> = {}): PathBrowser {
  return {
    device: undefined, devices: ['gpu-box'], setDevice: vi.fn(), input: '~/', setInput: vi.fn(),
    rows: [DIR, FILE], listing: { path: '/srv', parent: '/', entries: [], truncated: false },
    loading: false, error: null, open: vi.fn(), up: vi.fn(),
    pick: vi.fn((row?: PathSuggestion) => row?.pick ?? { path: '/srv', kind: 'dir' as const }),
    ...overrides,
  };
}

let renderer: ReactTestRenderer;
afterEach(() => { act(() => renderer?.unmount()); browserState.current = null; });

function mount(node: JSX.Element): ReactTestRenderer {
  act(() => { renderer = create(<LangProvider>{node}</LangProvider>); });
  return renderer;
}

const byProp = (name: string, value: string) => renderer.root.findAll((node) => node.props[name] === value && typeof node.type === 'string');
const stop = { stopPropagation: vi.fn() };

describe('MobilePathMenu', () => {
  it('opens a folder or device on tap, inserts a file on tap, and a folder from its +', () => {
    const state = completion();
    mount(<MobilePathMenu completion={state} />);
    act(() => byProp('data-mobile-path-row', 'entry:atlas')[0].props.onClick());
    expect(state.enter).toHaveBeenCalledWith(DIR);
    act(() => byProp('data-mobile-path-row', 'device:gpu-box')[0].props.onClick());
    expect(state.enter).toHaveBeenCalledWith(HOME);
    act(() => byProp('data-mobile-path-row', 'entry:notes.md')[0].props.onClick());
    expect(state.pick).toHaveBeenCalledWith(FILE);
    const takes = renderer.root.findAll((node) => node.type === 'button' && node.props['data-path-take'] !== undefined);
    expect(takes).toHaveLength(1);
    expect(takes[0].props['aria-label']).toBe('Insert');
    act(() => takes[0].props.onClick(stop));
    expect(state.pick).toHaveBeenLastCalledWith(DIR);
  });

  it('says why a folder cannot be listed', () => {
    mount(<MobilePathMenu completion={completion({ suggestions: [], error: 'device gpu-box is offline' })} />);
    expect(renderer.root.findByProps({ 'data-mobile-path-status': '' }).props.children).toBe('Can’t open this folder · device gpu-box is offline');
  });
});

describe('MPathBrowserBody', () => {
  it('switches devices, drills into folders and takes a row or the folder shown', () => {
    const state = browser();
    const onPick = vi.fn();
    mount(<MPathBrowserBody browser={state} mode="insert" onPick={onPick} />);
    const pills = renderer.root.findAll((node) => node.type === 'button' && node.props['data-path-device-option'] !== undefined);
    expect(pills.map((node) => [node.props.children, node.props['aria-checked']])).toEqual([['Server', true], ['gpu-box', false]]);
    act(() => pills[1].props.onClick());
    expect(state.setDevice).toHaveBeenCalledWith('gpu-box');
    act(() => byProp('data-browser-row', 'atlas')[0].props.onClick());
    expect(state.open).toHaveBeenCalledWith(DIR);
    act(() => byProp('data-browser-row', 'notes.md')[0].props.onClick());
    expect(onPick).toHaveBeenLastCalledWith({ path: '/srv/notes.md', kind: 'file' });
    act(() => byProp('data-action', 'parent')[0].props.onClick());
    expect(state.up).toHaveBeenCalled();
    const takeFolder = byProp('data-action', 'take-folder')[0];
    expect(takeFolder.props.children).toBe('Insert this folder');
    act(() => takeFolder.props.onClick());
    expect(onPick).toHaveBeenLastCalledWith({ path: '/srv', kind: 'dir' });
    expect(renderer.root.findByProps({ 'data-path-input': true }).props.style.font).toContain('16px');
  });

  it('is the ＋ menu sheet\'s body, titled for it', () => {
    browserState.current = browser();
    const onPick = vi.fn();
    mount(<PathBrowserSheet onPick={onPick} onClose={vi.fn()} />);
    expect(renderer.root.findByProps({ 'data-mobile-path-browser': 'insert' })).toBeTruthy();
    expect(renderer.root.findAll((node) => node.children.includes('Server path…'))).not.toHaveLength(0);
  });
});

describe('AllowedPathsSheet', () => {
  const paths = [{ device: 'gpu-box', path: '/data', write: true }];
  const control = (): AllowedPathsControl => ({ paths, add: vi.fn(), remove: vi.fn(), setWrite: vi.fn(), error: null });

  it('edits each folder, and adds by browsing in place', () => {
    const list = control();
    browserState.current = browser();
    mount(<AllowedPathsSheet control={list} onClose={vi.fn()} />);
    expect(byProp('data-allowed-path', 'gpu-box:/data')).toHaveLength(1);
    act(() => byProp('data-action', 'toggle-write')[0].props.onClick());
    expect(list.setWrite).toHaveBeenCalledWith(allowedPathKey(paths[0]), false);
    act(() => byProp('data-action', 'remove')[0].props.onClick());
    expect(list.remove).toHaveBeenCalledWith(allowedPathKey(paths[0]));
    act(() => byProp('data-action', 'add-path')[0].props.onClick());
    const take = renderer.root.findAll((node) => node.type === 'button' && node.props['data-path-take'] !== undefined)[0];
    expect(take.props['aria-label']).toBe('Add');
    act(() => take.props.onClick(stop));
    expect(list.add).toHaveBeenCalledWith({ path: '/srv/atlas', kind: 'dir' });
    expect(byProp('data-action', 'add-path')).toHaveLength(1);
  });
});

describe('mobile composer entry points', () => {
  it('lists the server path browser last in the ＋ menu', () => {
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const onServerPath = vi.fn();
    mount(<AttachMenu onClose={vi.fn()} onCamera={vi.fn()} onLibrary={vi.fn()} onFile={vi.fn()} onCommands={vi.fn()} onServerPath={onServerPath} />);
    const item = renderer.root.findByProps({ 'data-plus-item': 'server-path' });
    act(() => item.props.onClick());
    expect(onServerPath).toHaveBeenCalled();
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
  });

  it('seats the allowed-folder chip beside the clean switch', () => {
    const onOpen = vi.fn();
    const selection = { setAgentOpen: vi.fn(), setOpen: vi.fn() } as never;
    const view = { chip: { main: 'opus', sub: null }, agentChip: null } as never;
    mount(<ComposerTools selection={selection} view={view} clean={{ on: true, disabled: false, onToggle: vi.fn() }} allowed={{ count: 0, onOpen }} />);
    const chips = renderer.root.findAll((node) => node.type === 'button' && node.props['data-chip'] !== undefined);
    expect(chips.map((node) => node.props['data-chip'])).toEqual(['clean', 'allowed-paths', 'selection']);
    expect(chips[1].props['aria-label']).toBe('Allowed paths · 0');
    act(() => chips[1].props.onClick());
    expect(onOpen).toHaveBeenCalled();
  });

  it('folds clean mode into the environment chip when there is one', () => {
    const setAgentOpen = vi.fn();
    const selection = { setAgentOpen, setOpen: vi.fn() } as never;
    const view = { chip: { main: 'opus', sub: null }, agentChip: { label: 'main', followingDefault: true } } as never;
    mount(<ComposerTools selection={selection} view={view} clean={{ on: true, disabled: false, onToggle: vi.fn() }} allowed={{ count: 0, onOpen: vi.fn() }} />);
    const chips = renderer.root.findAll((node) => node.type === 'button' && node.props['data-chip'] !== undefined);
    expect(chips.map((node) => node.props['data-chip'])).toEqual(['agent', 'selection']);
    expect(chips[0].props['data-agent-clean']).toBe('true');
    expect(chips[0].props['aria-label']).toBe('Agent · main · Clean');
    expect(chips[0].props.style.background).toBe('var(--ink-solid-bg)');
    expect(chips[0].findAll((node) => node.type === 'svg')).toHaveLength(1);
    act(() => chips[0].props.onClick());
    expect(setAgentOpen).toHaveBeenCalledWith(true);
  });

  it('drops the thinking level only when the full engine chip outgrows the room the row leaves it', () => {
    const box = (width: number, extra: object = {}) => ({ getBoundingClientRect: () => ({ width }), ...extra }) as never;
    const agent = box(68, { previousElementSibling: null });
    const chip = (rowWidth: number) => box(140, { parentElement: box(rowWidth), previousElementSibling: agent });
    expect(fullFaceFits(chip(230), box(156))).toBe(true);
    expect(fullFaceFits(chip(229.5), box(156))).toBe(false);
  });
});
