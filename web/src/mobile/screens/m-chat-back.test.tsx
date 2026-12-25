// Android back inside a chat closes what is open over it (the long-press menu, a message edit, the
// full-screen editor) before it leaves the chat; a chat kept mounted behind another screen holds
// no claim on back at all.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenActiveContext } from '@/design/screen-active';
import { ComposerFullscreen } from '@/mobile/ui/composer';
import { MessageBackDismiss } from './MChatMessageActions';
import type { MEditMode, MMsgMenu } from './MChatView.types';

/** A window whose history is a plain list; `back` fires popstate the way a hardware back does. */
function fakeWindow() {
  const entries: unknown[] = [{ idx: 0 }];
  let index = 0;
  const listeners = new Set<() => void>();
  const win = {
    history: {
      get state() { return entries[index]; },
      pushState(state: unknown) { entries.splice(index + 1); entries.push(state); index += 1; },
      back() { if (index === 0) return; index -= 1; for (const fn of [...listeners]) fn(); },
    },
    addEventListener: (type: string, fn: () => void) => { if (type === 'popstate') listeners.add(fn); },
    removeEventListener: (type: string, fn: () => void) => { if (type === 'popstate') listeners.delete(fn); },
  };
  return { win, depth: () => index };
}

let history: ReturnType<typeof fakeWindow>;
beforeEach(() => {
  history = fakeWindow();
  vi.stubGlobal('window', history.win);
});
afterEach(() => vi.unstubAllGlobals());

const armed = () => act(async () => { await Promise.resolve(); });

const menu = (onClose = vi.fn()): MMsgMenu => ({ rowIndex: 0, anchorTop: null, onCopy: vi.fn(), onClose });
const editing = (onCancel = vi.fn()): MEditMode => ({ rowIndex: 0, onCancel } as unknown as MEditMode);

describe('back in a chat', () => {
  it('closes the long-press menu, then cancels the edit under it, before leaving', async () => {
    const onClose = vi.fn();
    const onCancel = vi.fn();
    const edit = editing(onCancel);
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(<MessageBackDismiss menu={menu(onClose)} editing={edit} />); });
    await armed();
    expect(history.depth()).toBe(1);

    act(() => history.win.history.back());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    // The menu is gone; the edit is still up, and back is armed again for it.
    act(() => tree.update(<MessageBackDismiss menu={null} editing={edit} />));
    await armed();
    expect(history.depth()).toBe(1);

    act(() => history.win.history.back());
    expect(onCancel).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
    expect(history.depth()).toBe(0);
  });

  it('gives the history entry back when the menu is closed by a tap', async () => {
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(<MessageBackDismiss menu={menu()} editing={null} />); });
    await armed();
    expect(history.depth()).toBe(1);
    act(() => tree.unmount());
    expect(history.depth()).toBe(0);
  });

  it('collapses the full-screen editor instead of leaving the chat', async () => {
    const onCollapse = vi.fn();
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(<ComposerFullscreen value="draft" placeholder="" onCollapse={onCollapse} />, {
        createNodeMock: () => ({ focus: () => {}, setSelectionRange: () => {}, value: 'draft' }),
      });
    });
    await armed();
    act(() => history.win.history.back());
    expect(onCollapse).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('holds nothing while the chat is kept behind another screen', async () => {
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        <ScreenActiveContext.Provider value={false}>
          <MessageBackDismiss menu={null} editing={editing()} />
        </ScreenActiveContext.Provider>,
      );
    });
    await armed();
    expect(history.depth()).toBe(0);
    act(() => tree.unmount());
  });
});
