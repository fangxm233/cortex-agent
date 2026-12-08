import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ChatSessionLinkContext, type ChatSessionLinkProps } from '@/design/ChatSessionLink';
import { withSessionRefs } from '@/features/session/composer/session-ref';
import { quoteMessage } from './message-quote';
import { QuotedMessageText } from './QuotedMessageText';

vi.mock('@/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/i18n')>();
  return { ...actual, useVocab: () => actual.en };
});

const A = { sessionId: 'aaaa1111-0000-4000-8000-000000000001', title: 'Plan A' };
const B = { sessionId: 'bbbb2222-0000-4000-8000-000000000002', title: 'Plan B' };

describe('QuotedMessageText references', () => {
  it('draws the trailing reference block as chips under the text', () => {
    const html = renderToStaticMarkup(<QuotedMessageText text={withSessionRefs([A, B], 'Compare these')} />);
    expect(html).toContain('Compare these');
    expect(html).not.toContain('cortex://');
    expect(html.match(/data-session-ref=""/g)).toHaveLength(2);
    expect(html).toContain('Plan A');
    expect(html).toContain('Plan B');
  });

  it('keeps the quote above and the chips below', () => {
    const html = renderToStaticMarkup(<QuotedMessageText text={quoteMessage('they said', withSessionRefs([A], 'ok?'))} />);
    expect(html.indexOf('data-message-quote')).toBeLessThan(html.indexOf('ok?'));
    expect(html.indexOf('ok?')).toBeLessThan(html.indexOf('data-message-refs'));
  });

  it('shows a references-only message as chips alone, and plain text untouched', () => {
    expect(renderToStaticMarkup(<QuotedMessageText text={withSessionRefs([A], '')} />)).not.toContain('[Plan A]');
    expect(renderToStaticMarkup(<QuotedMessageText text="plain [x](cortex://session/abc) inline" />))
      .toBe('plain [x](cortex://session/abc) inline');
  });

  it('opens through the host link when one is provided', () => {
    const open = vi.fn();
    const Link = ({ sessionId, title }: ChatSessionLinkProps) => <button onClick={() => open(sessionId)}>{title}</button>;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <ChatSessionLinkContext.Provider value={Link}><QuotedMessageText text={withSessionRefs([A], 'x')} /></ChatSessionLinkContext.Provider>,
      );
    });
    act(() => renderer.root.findByType('button').props.onClick());
    expect(open).toHaveBeenCalledWith(A.sessionId);
  });
});
