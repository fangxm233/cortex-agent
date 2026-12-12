import { forwardRef, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useFieldVariant } from './agenda-field-kit';
import { ChevronGlyph } from './AgendaGlyphs';

// The editor's property rows: an icon in a narrow column, then the value itself, with no field
// label. Shared pieces: the row, its error line, the small switch at a row's end, and the quiet
// text button with a caret that opens a menu.

export const ROW_ICON_WIDTH = 16;
const ROW_GAP = 10;

/** One property: the icon, the value (wrapping onto more lines if it must), and an optional
 *  trailing control that stays on the first line (All day, No date). */
export function PropRow({ icon, children, field, trailing, style }: {
  icon: ReactNode; children: ReactNode; field?: string; trailing?: ReactNode; style?: CSSProperties;
}): JSX.Element {
  const mobile = useFieldVariant() === 'mobile';
  const line = mobile ? 44 : 34;
  return (
    <div data-agenda-row-prop={field} style={{
      display: 'flex', alignItems: 'flex-start', gap: ROW_GAP, minWidth: 0, fontSize: mobile ? 15 : 13, color: 'var(--proto-ink-2)', ...style,
    }}>
      <span aria-hidden="true" style={{ width: ROW_ICON_WIDTH, height: line, flex: 'none', display: 'grid', placeItems: 'center', color: 'var(--proto-faint)' }}>
        {icon}
      </span>
      <div style={{ flex: 1, minWidth: 0, minHeight: line, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0 6px' }}>{children}</div>
      {trailing && <div style={{ flex: 'none', height: line, display: 'flex', alignItems: 'center' }}>{trailing}</div>}
    </div>
  );
}

/** A line under a row, lined up with the row's content: an error, or a faint note. */
export function RowNote({ children, tone = 'danger' }: { children: ReactNode; tone?: 'danger' | 'faint' }): JSX.Element {
  return (
    <div role={tone === 'danger' ? 'alert' : undefined} style={{
      margin: '-2px 0 4px', paddingLeft: ROW_ICON_WIDTH + ROW_GAP, fontSize: 11.5,
      color: tone === 'danger' ? 'var(--proto-danger)' : 'var(--proto-muted)',
    }}>{children}</div>
  );
}

/** A label and a small switch, pushed to the row's end (All day, No date). */
export function RowSwitch({ checked, onChange, label, field }: {
  checked: boolean; onChange: (checked: boolean) => void; label: string; field: string;
}): JSX.Element {
  return (
    <button type="button" role="switch" aria-checked={checked} data-agenda-switch={field} onClick={() => onChange(!checked)} className={MENU_FOCUS}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, border: 0, padding: '2px 0 2px 4px', borderRadius: 6,
        background: 'transparent', font: 'inherit', fontSize: 12, color: 'var(--proto-muted)', cursor: 'pointer', whiteSpace: 'nowrap',
      }}>
      {label}
      <span aria-hidden="true" style={{
        position: 'relative', width: 26, height: 15, borderRadius: 8, flex: 'none', transition: 'background .15s',
        background: checked ? 'var(--proto-accent)' : 'var(--proto-line-3)',
      }}>
        <span style={{
          position: 'absolute', top: 2, left: checked ? 13 : 2, width: 11, height: 11, borderRadius: 6, background: 'var(--proto-card)',
          transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,.15)',
        }} />
      </span>
    </button>
  );
}

/** A quiet text button with a caret: the repeat and project rows' menu trigger. */
export const MenuText = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { placeholder?: boolean }>(
  function MenuText({ children, placeholder = false, style, ...rest }, ref) {
    return (
      <button ref={ref} type="button" {...rest} className={`${MENU_FOCUS} hover:bg-proto-line-2`} style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%', margin: '0 -6px', padding: '3px 6px', border: 0,
        borderRadius: 6, background: 'transparent', font: 'inherit', textAlign: 'left', cursor: 'pointer',
        color: placeholder ? 'var(--proto-faint)' : 'var(--proto-ink-2)', ...style,
      }}>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{children}</span>
        <span aria-hidden="true" style={{ color: 'var(--proto-faint)', display: 'grid', flex: 'none' }}><ChevronGlyph dir="down" size={10} /></span>
      </button>
    );
  },
);

/** A borderless input that reads as the row's value. */
export function useBareInput(): CSSProperties {
  const mobile = useFieldVariant() === 'mobile';
  return {
    flex: 1, minWidth: 0, width: '100%', border: 0, outline: 'none', padding: '4px 0', background: 'transparent',
    font: 'inherit', fontSize: mobile ? 16 : 13, color: 'var(--proto-ink)',
  };
}
