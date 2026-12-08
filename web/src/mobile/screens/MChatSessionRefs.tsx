import { fmt, useVocabOptional } from '@/i18n';
import { MC } from '@/mobile/ui/kit';
import { MAX_SESSION_REFS, type SessionRef } from '@/features/session/composer/session-ref';
import { SessionRefChip, SessionRefGlyph } from '@/features/session/composer/SessionRefChip';
import type { SessionRefCompletion } from '@/features/session/composer/useSessionRefCompletion';

// The phone's referenced conversations: the `#` menu in the slash menu's slot (tap to reference)
// and the chips above the composer.

/** The `#` menu, in the slash menu's slot. */
export function MobileSessionRefMenu({ completion }: { completion: SessionRefCompletion }): JSX.Element {
  const copy = useVocabOptional();
  const rows = completion.suggestions;
  const status = completion.full ? fmt(copy.srFull, { n: MAX_SESSION_REFS }) : completion.loading ? copy.cmLoading : copy.srNone;
  return (
    <div data-mobile-session-ref-menu="" role="listbox" aria-label={copy.srMenu}
      style={{ margin: '0 0 7px', maxHeight: 264, overflowY: 'auto', border: `1px solid ${MC.hairline}`, borderRadius: 'var(--r-card)', background: 'var(--material-inset-bg)', boxShadow: 'var(--material-control-shadow)' }}>
      {rows.map((row) => (
        <div key={row.key} role="option" aria-selected={false} data-mobile-session-ref-row={row.key} onClick={() => completion.pick(row)}
          style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, padding: '0 12px', borderBottom: `1px solid ${MC.divider}`, color: MC.muted, cursor: 'pointer' }}>
          <SessionRefGlyph size={14} />
          <span style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, color: MC.ink }}>{row.ref.title}</span>
          {row.detail ? <span style={{ flex: 'none', marginLeft: 'auto', maxWidth: '40%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: MC.muted }}>{row.detail}</span> : null}
        </div>
      ))}
      {rows.length === 0 ? <div data-mobile-session-ref-status="" style={{ padding: '12px', fontSize: 13, color: MC.muted }}>{status}</div> : null}
    </div>
  );
}

/** The conversations the next message references, above the composer. */
export function MobileSessionRefChips({ refs, onRemove }: {
  refs: readonly SessionRef[];
  onRemove: (sessionId: string) => void;
}): JSX.Element | null {
  if (refs.length === 0) return null;
  return (
    <div data-mobile-composer-refs="" style={{ display: 'flex', gap: 6, padding: '0 2px 7px', overflowX: 'auto' }}>
      {refs.map((ref) => (
        <SessionRefChip key={ref.sessionId} size="touch" title={ref.title} onRemove={() => onRemove(ref.sessionId)} />
      ))}
    </div>
  );
}
