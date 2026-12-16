import { IconButton } from '@/design/IconButton';
import { fmt, useVocab } from '@/i18n';
import { CalendarGlyph } from './AgendaGlyphs';
import { useAgendaBadge } from './useAgendaBadge';
import { useAgendaModal } from './useAgendaModal';

// The top bar's agenda key. Its badge counts today's open items still ahead plus overdue deadlines.

export function AgendaKey(): JSX.Element {
  const L = useVocab();
  const count = useAgendaBadge();
  const { open } = useAgendaModal();
  const label = count ? `${L.agOpen} · ${fmt(L.agBadge, { n: count })}` : L.agOpen;
  return (
    <IconButton size={32} label={label} data-agenda-key onClick={() => open()}>
      <CalendarGlyph />
      {count > 0 && (
        <span data-agenda-badge aria-hidden="true" style={{
          position: 'absolute', top: 2, right: 1, minWidth: 14, height: 14, padding: '0 3px', boxSizing: 'border-box',
          borderRadius: 7, background: 'var(--proto-accent)', color: 'var(--ink-solid-fg)', fontSize: 9.5, fontWeight: 650,
          lineHeight: '14px', textAlign: 'center', fontVariantNumeric: 'tabular-nums', pointerEvents: 'none',
        }}>{count > 99 ? '99+' : count}</span>
      )}
    </IconButton>
  );
}
