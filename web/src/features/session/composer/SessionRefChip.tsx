import type { CSSProperties } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useVocab } from '@/i18n';

// A conversation a message references: the composer's removable chip, and the chip a sent message
// or a reply shows, which opens that conversation. Quiet fill like the composer's setting chips.

/** A referenced conversation: a speech bubble. */
export function SessionRefGlyph({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none', opacity: 0.75 }}>
      <path d="M3 3h10a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H7.5L4.5 14v-2.5H3A1.5 1.5 0 0 1 1.5 10V4.5A1.5 1.5 0 0 1 3 3z" />
    </svg>
  );
}

export type SessionRefChipSize = 'field' | 'inline' | 'touch';

export interface SessionRefChipProps {
  title: string;
  /** The conversation no longer exists: a muted chip that opens nothing. */
  deleted?: boolean;
  onOpen?: () => void;
  onRemove?: () => void;
  size?: SessionRefChipSize;
}

const FACE: Record<SessionRefChipSize, CSSProperties> = {
  field: { height: 26, font: '400 12.5px var(--font-ui)' },
  inline: { height: 22, font: '400 12px var(--font-ui)' },
  touch: { height: 30, font: '400 13px var(--font-ui)' },
};

const LABEL: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, height: '100%', padding: '0 8px',
  border: 0, background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left',
};
const TITLE: CSSProperties = { minWidth: 0, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

function chipStyle(size: SessionRefChipSize, deleted: boolean): CSSProperties {
  return {
    ...FACE[size], display: 'inline-flex', alignItems: 'center', maxWidth: '100%', boxSizing: 'border-box',
    verticalAlign: 'middle', borderRadius: 'var(--r-chip)', background: 'var(--proto-line-2)',
    color: deleted ? 'var(--proto-faint)' : 'var(--proto-ink-2)', whiteSpace: 'nowrap',
  };
}

function RemoveKey({ onRemove }: { onRemove: () => void }): JSX.Element {
  const L = useVocab();
  return (
    <button type="button" className={MENU_FOCUS} aria-label={L.srRemove} title={L.srRemove} onClick={onRemove}
      style={{ flex: 'none', width: 18, height: 18, margin: '0 4px 0 -4px', padding: 0, border: 0,
        borderRadius: 'var(--r-chip)', background: 'transparent', color: 'var(--proto-muted)', cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <svg width="9" height="9" viewBox="0 0 10 10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2 2l6 6M8 2l-6 6" />
      </svg>
    </button>
  );
}

export function SessionRefChip({ title, deleted = false, onOpen, onRemove, size = 'field' }: SessionRefChipProps): JSX.Element {
  const L = useVocab();
  const shown = deleted ? L.srDeleted : title;
  const face = <><SessionRefGlyph size={size === 'touch' ? 13 : 12} /><span style={TITLE}>{shown}</span></>;
  const opens = !!onOpen && !deleted;
  return (
    <span data-session-ref="" data-session-ref-deleted={deleted || undefined} style={chipStyle(size, deleted)}>
      {opens ? (
        <button type="button" className={MENU_FOCUS} title={`${L.srOpen} · ${title}`} onClick={onOpen}
          style={{ ...LABEL, cursor: 'pointer' }}>{face}</button>
      ) : <span title={title} style={LABEL}>{face}</span>}
      {onRemove ? <RemoveKey onRemove={onRemove} /> : null}
    </span>
  );
}
