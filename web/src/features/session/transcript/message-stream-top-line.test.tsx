import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, create } from 'react-test-renderer';
import { en, LangProvider } from '@/i18n';
import { MessageStream } from './MessageStream';
import type { ChatRow } from './transcript-vm';
import { forgetReadingPositions } from './useStickToBottom';

afterEach(forgetReadingPositions);

const scroller = () => ({
  scrollTop: 0, scrollHeight: 2000, clientHeight: 500,
  getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [], style: { setProperty: () => {} },
});

function mount(node: JSX.Element) {
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<LangProvider>{node}</LangProvider>, { createNodeMock: (el) => (el.props.onScroll ? scroller() : {}) }); });
  return tree;
}

const text = (tree: ReturnType<typeof create>) => JSON.stringify(tree.toJSON());
const rows: ChatRow[] = [{ kind: 'divider', text: 'today' }];

describe('MessageStream top line', () => {
  it('says the messages are loading on a first open instead of showing a blank pane', () => {
    const tree = mount(<MessageStream rows={[]} loading streamKey="s1" />);
    expect(tree.root.findAllByProps({ 'data-transcript-loading': '' })).toHaveLength(1);
    expect(text(tree)).toContain(en.msgLoadingHistory);
    tree.unmount();
  });

  it('shows an older page on its way, and a failed one with a retry', () => {
    const retry = vi.fn();
    const tree = mount(<MessageStream rows={rows} loading={false} streamKey="s1" hasMore olderState="loading" onRetryOlder={retry} />);
    expect(text(tree)).toContain(en.msgLoadingOlder);
    act(() => tree.update(<LangProvider><MessageStream rows={rows} loading={false} streamKey="s1" hasMore olderState="error" onRetryOlder={retry} /></LangProvider>));
    expect(text(tree)).toContain(en.msgOlderFailed);
    act(() => tree.root.findByProps({ 'data-action': 'retry-older' }).props.onClick());
    expect(retry).toHaveBeenCalledOnce();
    tree.unmount();
  });

  it('shows nothing once the history is in', () => {
    const tree = mount(<MessageStream rows={rows} loading={false} streamKey="s1" />);
    expect(tree.root.findAllByProps({ 'data-transcript-loading': '' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ 'data-transcript-older': 'error' })).toHaveLength(0);
    tree.unmount();
  });
});
