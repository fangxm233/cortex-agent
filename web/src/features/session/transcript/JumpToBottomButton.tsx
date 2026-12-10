import type { CSSProperties } from 'react';
import { useVocabOptional } from '@/i18n';
import { Arrow } from './UnseenJumpPill';

/** A round control in the stream's bottom corner, in the same material as the unseen-reply pill,
 *  which keeps the centre; `bottom` and `right` come from the surface. */
const BUTTON: CSSProperties = {
  position: 'absolute', zIndex: 3,
  display: 'grid', placeItems: 'center', padding: 0,
  width: 32, height: 32, borderRadius: '50%',
  border: '1px solid var(--proto-line-2)',
  background: 'var(--material-control-bg)', boxShadow: 'var(--material-control-shadow)',
  cursor: 'pointer',
  animation: 'cxfade .18s ease both',
};

const TOUCH: CSSProperties = { width: 40, height: 40 };

/** Back to the latest message (see useBottomJump). */
export function JumpToBottomButton({ shown, onJump, bottom, right, touch = false }: {
  shown: boolean;
  onJump: () => void;
  bottom: string | number;
  right: string | number;
  touch?: boolean;
}): JSX.Element | null {
  const L = useVocabOptional();
  if (!shown) return null;
  return (
    <button type="button" data-jump-to-bottom="" onClick={onJump} aria-label={L.chatJumpToBottom} title={L.chatJumpToBottom}
      style={{ ...BUTTON, ...(touch ? TOUCH : null), bottom, right }}>
      <Arrow up={false} />
    </button>
  );
}
