import { useRef, type CSSProperties, type ReactNode } from 'react';
import { MENU_FOCUS } from './MenuChrome';

// A date or time shown as a formatted token ("12月14日 周一", "23:59") that opens the platform's own
// picker: a hidden native input under it, opened with showPicker() where the browser has it, and by
// focusing and clicking the input where it does not. For phones, where the system wheels beat any
// drawn picker; the token keeps the app's own format instead of the input's locale format.

export interface NativePickerTokenProps {
  type: 'date' | 'time';
  /** 'YYYY-MM-DD' or 'HH:mm'. */
  value: string;
  onChange: (value: string) => void;
  label: string;
  children: ReactNode;
  style?: CSSProperties;
}

export const TOKEN_STYLE: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', height: 26, padding: '0 8px', borderRadius: 6, border: 0, cursor: 'pointer',
  background: 'var(--proto-line-2)', color: 'var(--proto-ink)', font: 'inherit', fontSize: 13, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
};

function openPicker(input: HTMLInputElement | null): void {
  if (!input) return;
  try {
    if (typeof input.showPicker === 'function') { input.showPicker(); return; }
  } catch { /* not allowed here: fall through to focus */ }
  input.focus();
  input.click();
}

export function NativePickerToken({ type, value, onChange, label, children, style }: NativePickerTokenProps): JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  return (
    <span style={{ position: 'relative', display: 'inline-flex' }}>
      <button type="button" aria-label={label} data-picker-token={type} className={`${MENU_FOCUS} hover:bg-proto-line`}
        onClick={() => openPicker(input.current)} style={{ ...TOKEN_STYLE, ...style }}>{children}</button>
      <input ref={input} type={type} value={value} tabIndex={-1} aria-hidden="true" step={type === 'time' ? 60 : undefined}
        onChange={(event) => { if (event.target.value) onChange(event.target.value); }}
        style={{ position: 'absolute', inset: 0, opacity: 0, pointerEvents: 'none', width: '100%', height: '100%', border: 0, padding: 0 }} />
    </span>
  );
}
