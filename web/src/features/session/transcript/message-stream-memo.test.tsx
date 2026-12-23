import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, create } from 'react-test-renderer';
import { LangProvider } from '@/i18n';
import type { ChatRow } from './transcript-vm';
import { forgetReadingPositions } from './useStickToBottom';

const seen = vi.hoisted(() => new Map<string, number>());
vi.mock('./useRevealedText', () => ({
  useRevealedText: (text: string) => { seen.set(text, (seen.get(text) ?? 0) + 1); return text; },
}));

import { MessageStream } from './MessageStream';

afterEach(forgetReadingPositions);

const scroller = () => ({
  scrollTop: 0, scrollHeight: 2000, clientHeight: 500,
  getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [], style: { setProperty: () => {} },
});

describe('MessageStream while a reply streams', () => {
  it('re-renders only the row being written, not the settled replies above it', () => {
    const user: ChatRow = { kind: 'user', text: 'question', turnIndex: 0 };
    const settled: ChatRow = { kind: 'assistant', text: 'an earlier, settled reply', streaming: false };
    const preview = (text: string): ChatRow => ({ kind: 'assistant', text, streaming: true, preview: true });
    const view = (rows: ChatRow[]) => <LangProvider><MessageStream rows={rows} loading={false} streamKey="s" live /></LangProvider>;
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(view([user, settled, preview('wri')]), { createNodeMock: (el) => (el.props.onScroll ? scroller() : { getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }), querySelectorAll: () => [], style: {} }) }); });
    const before = seen.get('an earlier, settled reply') ?? 0;
    expect(before).toBeGreaterThan(0);
    // Each delta copies the row list and replaces only the preview row (see fillPreviews).
    act(() => tree.update(view([user, settled, preview('writing')])));
    act(() => tree.update(view([user, settled, preview('writing more')])));
    expect(seen.get('an earlier, settled reply')).toBe(before);
    expect(seen.get('writing more')).toBeGreaterThan(0);
    tree.unmount();
  });
});
