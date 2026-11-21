import { useEffect, useRef } from 'react';
import { MENU_BUTTON_STYLE, MENU_FOCUS, MENU_INSET, MENU_ROW_PAD_X, MENU_SURFACE, MONO } from '@/design/MenuChrome';
import { useVocab } from '@/i18n';
import type { PathSuggestion } from '@/features/session/composer/path-picker';
import type { PathCompletion } from '@/features/session/composer/usePathCompletion';
import { PathGlyph } from '@/features/session/composer/PathGlyph';

// The `@` path completion: the slash palette's card, position and keys, listing folders, recent
// picks and device homes instead of commands.

function PathRow({ row, active, onHover, onPick }: {
  row: PathSuggestion;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}): JSX.Element {
  const L = useVocab();
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (active) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [active]);
  const note = row.kind === 'folder' ? L.ppThisFolder : row.host ? L.ppServer : row.detail;
  return (
    <button
      type="button" role="option" aria-selected={active} ref={ref} className={MENU_FOCUS}
      data-path-row={row.key} data-path-active={active || undefined}
      onMouseEnter={onHover} onClick={onPick}
      style={{ ...MENU_BUTTON_STYLE, display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: `7px ${MENU_ROW_PAD_X}px`, background: active ? 'var(--proto-line-2)' : 'transparent', cursor: 'pointer' }}
    >
      <PathGlyph kind={row.kind} />
      <span style={{ flex: 'none', maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `500 12px ${MONO}`, color: active ? 'var(--proto-ink)' : 'var(--proto-ink-2)' }}>{row.label}</span>
      {note ? <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: 'var(--proto-muted)' }}>{note}</span> : null}
    </button>
  );
}

function PathMenuStatus({ completion }: { completion: PathCompletion }): JSX.Element | null {
  const L = useVocab();
  if (completion.suggestions.length > 0) return null;
  const text = completion.error ? `${L.ppListFailed} · ${completion.error}` : completion.loading ? L.cmLoading : L.ppNoMatches;
  return (
    <div data-path-status={completion.error ? 'error' : completion.loading ? 'loading' : 'empty'}
      style={{ padding: `8px ${MENU_ROW_PAD_X}px`, fontSize: 12.5, color: completion.error ? 'var(--proto-danger)' : 'var(--proto-muted)' }}>
      {text}
    </div>
  );
}

export function ComposerPathMenu({ completion }: { completion: PathCompletion }): JSX.Element {
  const L = useVocab();
  const rows = completion.suggestions;
  const active = Math.min(completion.activeIndex, rows.length - 1);
  // A click on a folder enters it, as Tab does; a file or the folder itself is inserted.
  const choose = (row: PathSuggestion): void => {
    if (row.kind === 'dir' || row.kind === 'device') completion.enter(row);
    else completion.pick(row);
  };
  return (
    <div data-menu="path" style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', marginBottom: -2, border: '1px solid var(--proto-line)', borderRadius: 'var(--r-card)', ...MENU_SURFACE, overflow: 'hidden', zIndex: 10 }}>
      <div role="listbox" style={{ maxHeight: 320, overflowY: 'auto', padding: MENU_INSET }}>
        {rows.map((row, index) => (
          <PathRow key={row.key} row={row} active={index === active}
            onHover={() => completion.setActiveIndex(index)} onPick={() => choose(row)} />
        ))}
        <PathMenuStatus completion={completion} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', margin: `0 ${MENU_INSET}px`, padding: `7px ${MENU_ROW_PAD_X}px 8px`, borderTop: '1px solid var(--proto-line)' }}>
        <span style={{ fontSize: 12, color: 'var(--proto-faint)' }}>↑↓ {L.wbNavigate} · {L.ppKeyOpen} · ⏎ {L.ppKeyInsert} · {L.wbEscDismiss}</span>
      </div>
    </div>
  );
}
