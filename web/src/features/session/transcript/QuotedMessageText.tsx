import { useContext } from 'react';
import { ChatSessionLinkContext, type ChatSessionLinkProps } from '@/design/ChatSessionLink';
import { splitSessionRefs, type SessionRef } from '@/features/session/composer/session-ref';
import { SessionRefChip } from '@/features/session/composer/SessionRefChip';
import { quotePreview, splitQuote } from './message-quote';

function StaticSessionRef({ title }: ChatSessionLinkProps): JSX.Element {
  return <SessionRefChip size="inline" title={title} />;
}

/** The conversations a message references (its trailing link block), as chips under its text. */
function MessageSessionRefs({ refs, spaced }: { refs: SessionRef[]; spaced: boolean }): JSX.Element {
  const Link = useContext(ChatSessionLinkContext) ?? StaticSessionRef;
  return (
    <span data-message-refs="" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: spaced ? 8 : 0, whiteSpace: 'normal' }}>
      {refs.map((ref) => <Link key={ref.sessionId} sessionId={ref.sessionId} title={ref.title} />)}
    </span>
  );
}

/** A message's text with the quote it opens with (see message-quote) drawn as a muted, clamped
 *  block above the reply, and the conversations it references (see session-ref) as chips below.
 *  Sits inside a `pre-wrap` bubble. */
export function QuotedMessageText({ text }: { text: string }): JSX.Element {
  const { quote, body: unquoted } = splitQuote(text);
  const { body, refs } = splitSessionRefs(unquoted);
  const refRow = refs.length > 0 ? <MessageSessionRefs refs={refs} spaced={!!(quote || body)} /> : null;
  if (!quote) return <>{refs.length ? body : text}{refRow}</>;
  return (
    <>
      <span
        data-message-quote=""
        style={{
          display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          borderLeft: '2px solid var(--proto-line-3)', paddingLeft: 8, marginBottom: body ? 6 : 0,
          fontSize: '0.92em', color: 'var(--proto-muted)', whiteSpace: 'normal',
        }}
      >
        {quotePreview(quote)}
      </span>
      {body}
      {refRow}
    </>
  );
}
