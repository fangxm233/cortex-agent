import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import * as RadixPopover from '@radix-ui/react-popover';
import { LangProvider } from '@/i18n';
import { allowedPathKey } from '@/features/session/composer/allowed-paths';
import type { AllowedPathsControl } from '@/features/session/composer/useAllowedPaths';

vi.mock('./PathBrowserPanel', async () => {
  const React = await import('react');
  return { PathBrowserPanel: (props: object) => React.createElement('path-browser-panel', props) };
});

import { AllowedPathsChip, AllowedPathsSection } from './AllowedPaths';

let renderer: ReactTestRenderer;
afterEach(() => act(() => renderer?.unmount()));

function control(overrides: Partial<AllowedPathsControl> = {}): AllowedPathsControl {
  return { paths: [], add: vi.fn(), remove: vi.fn(), setWrite: vi.fn(), error: null, ...overrides };
}

function mount(node: JSX.Element): ReactTestRenderer {
  act(() => { renderer = create(<LangProvider>{node}</LangProvider>); });
  return renderer;
}

const button = (action: string) => renderer.root.findAll((node) => node.type === 'button' && node.props['data-action'] === action);

describe('AllowedPathsSection', () => {
  const paths = [{ path: '/srv/orchard', write: true }, { device: 'gpu-box', path: '/data', write: false }];

  it('lists each folder in mono with its access, and edits one entry at a time', () => {
    const list = control({ paths });
    mount(<AllowedPathsSection control={list} />);
    const rows = renderer.root.findAll((node) => node.props['data-allowed-path'] !== undefined && node.type === 'div');
    expect(rows.map((row) => row.props['data-allowed-path'])).toEqual(['/srv/orchard', 'gpu-box:/data']);
    expect(rows[0].findByType('span').props.style.font).toContain('Mono');
    expect(button('toggle-write').map((node) => node.props.children)).toEqual(['Read & write', 'Read only']);
    act(() => button('toggle-write')[1].props.onClick());
    expect(list.setWrite).toHaveBeenCalledWith(allowedPathKey(paths[1]), true);
    act(() => button('remove')[0].props.onClick());
    expect(list.remove).toHaveBeenCalledWith(allowedPathKey(paths[0]));
  });

  it('says the workspace is all it has, and why a change was refused', () => {
    mount(<AllowedPathsSection control={control({ error: 'No such folder: /gone' })} />);
    expect(renderer.root.findAll((node) => node.children.includes('Only its workspace'))).not.toHaveLength(0);
    expect(renderer.root.findByProps({ role: 'alert' }).props.children).toEqual(['Couldn’t update the list', ' · ', 'No such folder: /gone']);
  });

  it('adds by browsing in place, then returns to the list', () => {
    const list = control();
    mount(<AllowedPathsSection control={list} />);
    act(() => button('add-path')[0].props.onClick());
    const browser = renderer.root.findByType('path-browser-panel' as any);
    expect(browser.props.mode).toBe('add');
    act(() => browser.props.onPick({ device: 'gpu-box', path: '/data', kind: 'dir' }));
    expect(list.add).toHaveBeenCalledWith({ device: 'gpu-box', path: '/data', kind: 'dir' });
    expect(renderer.root.findAllByType('path-browser-panel' as any)).toHaveLength(0);
    act(() => button('add-path')[0].props.onClick());
    act(() => button('back')[0].props.onClick());
    expect(renderer.root.findAllByType('path-browser-panel' as any)).toHaveLength(0);
  });
});

describe('AllowedPathsChip', () => {
  const chip = () => renderer.root.findByProps({ 'data-chip': 'allowed-paths' });

  it('reads + while empty and the count after, on the quiet chip, opening the list', () => {
    mount(<AllowedPathsChip control={control()} />);
    expect(chip().findAllByType('span').at(-1)!.props.children).toBe('+');
    expect(chip().props.style.background).toBe('var(--proto-line-2)');
    expect(renderer.root.findByType(RadixPopover.Root).props.open).toBe(false);
    act(() => renderer.update(<LangProvider><AllowedPathsChip control={control({ paths: [{ path: '/a', write: true }] })} /></LangProvider>));
    expect(chip().findAllByType('span').at(-1)!.props.children).toBe(1);
    expect(chip().props['aria-label']).toBe('Allowed folders · 1');
  });

  it('is inert while the session is created', () => {
    mount(<AllowedPathsChip control={control()} disabled />);
    expect(chip().props.disabled).toBe(true);
    expect(renderer.root.findAllByType(RadixPopover.Root)).toHaveLength(0);
  });
});
