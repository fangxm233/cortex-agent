import { useEffect, useRef } from 'react';
import { MENU_BUTTON_STYLE, MENU_FOCUS, MENU_INSET, MENU_ROW_PAD_X, MENU_SURFACE } from '@/design/MenuChrome';
import { fmt, useVocab } from '@/i18n';
import { MAX_SESSION_REFS, type SessionRef, type SessionRefSuggestion } from '@/features/session/composer/session-ref';
import { SessionRefChip, SessionRefGlyph } from '@/features/session/composer/SessionRefChip';
import type { SessionRefCompletion } from '@/features/session/composer/useSessionRefCompletion';

// The `#` conversation picker: the path menu's card, position and keys, listing conversations.

function RefRow({ row, active, onHover, onPick }: {
  row: SessionRefSuggestion;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}): JSX.Element {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [active]);
  return (
    <button
      type="button" role="option" aria-selected={active} ref={ref} className={MENU_FOCUS}
      data-session-ref-row={row.key} data-session-ref-active={active || undefined}
      onMouseEnter={onHover} onClick={onPick}
      style={{ ...MENU_BUTTON_STYLE, display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: `7px ${MENU_ROW_PAD_X}px`, background: active ? 'var(--proto-line-2)' : 'transparent', color: 'var(--proto-muted)', cursor: 'pointer' }}
    >
      <SessionRefGlyph />
      <span style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5, color: active ? 'var(--proto-ink)' : 'var(--proto-ink-2)' }}>{row.ref.title}</span>
      {row.detail ? <span style={{ flex: 'none', marginLeft: 'auto', maxWidth: '40%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--proto-muted)' }}>{row.detail}</span> : null}
    </button>
  );
}

function RefMenuStatus({ completion }: { completion: SessionRefCompletion }): JSX.Element | null {
  const L = useVocab();
  if (completion.suggestions.length > 0) return null;
  const text = completion.full ? fmt(L.srFull, { n: MAX_SESSION_REFS }) : completion.loading ? L.cmLoading : L.srNone;
  return (
    <div data-session-ref-status={completion.full ? 'full' : completion.loading ? 'loading' : 'empty'}
      style={{ padding: `8px ${MENU_ROW_PAD_X}px`, fontSize: 12.5, color: 'var(--proto-muted)' }}>
      {text}
    </div>
  );
}

export function ComposerSessionRefMenu({ completion }: { completion: SessionRefCompletion }): JSX.Element {
  const L = useVocab();
  const rows = completion.suggestions;
  const active = Math.min(completion.activeIndex, rows.length - 1);
  return (
    <div data-menu="session-ref" style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', marginBottom: -2, border: '1px solid var(--proto-line)', borderRadius: 'var(--r-card)', ...MENU_SURFACE, overflow: 'hidden', zIndex: 10 }}>
      <div role="listbox" aria-label={L.srMenu} style={{ maxHeight: 320, overflowY: 'auto', padding: MENU_INSET }}>
        {rows.map((row, index) => (
          <RefRow key={row.key} row={row} active={index === active}
            onHover={() => completion.setActiveIndex(index)} onPick={() => completion.pick(row)} />
        ))}
        <RefMenuStatus completion={completion} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', margin: `0 ${MENU_INSET}px`, padding: `7px ${MENU_ROW_PAD_X}px 8px`, borderTop: '1px solid var(--proto-line)' }}>
        <span style={{ fontSize: 12, color: 'var(--proto-faint)' }}>↑↓ {L.wbNavigate} · ⏎ {L.srKeyPick} · {L.wbEscDismiss}</span>
      </div>
    </div>
  );
}

/** The conversations the next message references, above the input. */
export function ComposerSessionRefChips({ refs, onRemove }: {
  refs: readonly SessionRef[];
  onRemove: (sessionId: string) => void;
}): JSX.Element | null {
  if (refs.length === 0) return null;
  return (
    <div data-composer-refs="" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '0 0 9px' }}>
      {refs.map((ref) => (
        <SessionRefChip key={ref.sessionId} title={ref.title} onRemove={() => onRemove(ref.sessionId)} />
      ))}
    </div>
  );
}
