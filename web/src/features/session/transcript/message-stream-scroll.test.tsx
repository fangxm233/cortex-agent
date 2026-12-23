import { afterEach, describe, expect, it } from 'vitest';
import { act, create } from 'react-test-renderer';
import { en, LangProvider, zh } from '@/i18n';
import { MessageStream } from './MessageStream';
import type { ChatRow } from './transcript-vm';
import { forgetReadingPositions } from './useStickToBottom';

// Each case opens its streams fresh: no reading position carried over from the one before.
afterEach(forgetReadingPositions);

// The scroll box is the only host node with an onScroll handler; every other ref gets an inert stub.
function fakeScroller() {
  return {
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
    style: { setProperty: () => {} },
  };
}

function rowsOf(label: string): ChatRow[] {
  return [{ kind: 'divider', text: label }];
}

describe('MessageStream scroll pin across sessions', () => {
  it('opens another session at its bottom even after the previous one was scrolled up', () => {
    const scroller = fakeScroller();
    const view = (streamKey: string, rows: ChatRow[]) => (
      <LangProvider>
        <MessageStream rows={rows} loading={false} streamKey={streamKey} />
      </LangProvider>
    );
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(view('a', rowsOf('a1')), {
        createNodeMock: (el) => (el.props.onScroll ? scroller : {}),
      });
    });
    expect(scroller.scrollTop).toBe(2000);

    // The user reads back through session a: the pin releases and new rows no longer move the view.
    scroller.scrollTop = 300;
    const box = tree.root.find((n) => typeof n.type === 'string' && typeof n.props.onScroll === 'function');
    act(() => box.props.onScroll());
    act(() => tree.update(view('a', rowsOf('a2'))));
    expect(scroller.scrollTop).toBe(300);

    // Switching to session b lands on its latest message, and it stays pinned as b grows.
    act(() => tree.update(view('b', rowsOf('b1'))));
    expect(scroller.scrollTop).toBe(2000);
    scroller.scrollHeight = 2600;
    act(() => tree.update(view('b', rowsOf('b2'))));
    expect(scroller.scrollTop).toBe(2600);
    tree.unmount();
  });
});

describe('MessageStream jump to the latest message', () => {
  it('offers the way back once the reader is half a screen up, and takes them to the bottom', () => {
    const scroller = fakeScroller();
    const view = (rows: ChatRow[]) => (
      <LangProvider>
        <MessageStream rows={rows} loading={false} streamKey="a" />
      </LangProvider>
    );
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(view(rowsOf('a1')), { createNodeMock: (el) => (el.props.onScroll ? scroller : {}) });
    });
    const box = tree.root.find((n) => typeof n.type === 'string' && typeof n.props.onScroll === 'function');
    const scrollTo = (top: number) => {
      scroller.scrollTop = top;
      act(() => box.props.onScroll());
    };
    const button = () => tree.root.findAll((n) => n.type === 'button' && n.props['data-jump-to-bottom'] !== undefined)[0];

    // At the bottom, and a small nudge up from it: no button.
    expect(scroller.scrollTop).toBe(2000);
    expect(button()).toBeUndefined();
    scrollTo(1400);
    expect(button()).toBeUndefined();

    // A reply lands below the reader: the bottom moves away without a scroll.
    scroller.scrollHeight = 2600;
    act(() => tree.update(view(rowsOf('a2'))));
    expect(scroller.scrollTop).toBe(1400);
    expect(button()).toBeDefined();
    expect([en.chatJumpToBottom, zh.chatJumpToBottom]).toContain(button().props['aria-label']);

    // The jump lands at the bottom, hides the button and follows what streams in next.
    act(() => button().props.onClick());
    expect(scroller.scrollTop).toBe(2600);
    expect(button()).toBeUndefined();
    scroller.scrollHeight = 2800;
    act(() => tree.update(view(rowsOf('a3'))));
    expect(scroller.scrollTop).toBe(2800);

    scrollTo(300);
    expect(button()).toBeDefined();
    tree.unmount();
  });
});
