import { createContext, useContext, type CSSProperties, type ReactNode } from 'react';
import { FIELD_INPUT_STYLE, FieldCell, MSelect, Select } from '@/design';

// The editor's field chrome, in two densities: `desktop` for the modal's side panel (36px cells,
// Radix select) and `mobile` for the bottom sheet (44px cells, sheet picker, 16px text).

export type FieldVariant = 'desktop' | 'mobile';

export const FieldVariantContext = createContext<FieldVariant>('desktop');

export function useFieldVariant(): FieldVariant {
  return useContext(FieldVariantContext);
}

export function useCellStyle(): CSSProperties | undefined {
  return useFieldVariant() === 'mobile' ? { height: 44 } : undefined;
}

export function useInputStyle(): CSSProperties {
  return useFieldVariant() === 'mobile' ? { ...FIELD_INPUT_STYLE, fontSize: 16 } : FIELD_INPUT_STYLE;
}

const LABEL: CSSProperties = { fontSize: 12, fontWeight: 550, color: 'var(--proto-muted)', marginBottom: 5 };

export function Field({ label, error, children, field }: {
  label?: string; error?: string | null; children: ReactNode; field?: string;
}): JSX.Element {
  return (
    <div data-agenda-field={field} style={{ minWidth: 0 }}>
      {label && <div style={LABEL}>{label}</div>}
      {children}
      {error && <div role="alert" style={{ marginTop: 4, fontSize: 11.5, color: 'var(--proto-danger)' }}>{error}</div>}
    </div>
  );
}

export function TextField({ value, onChange, label, placeholder, invalid, field }: {
  value: string; onChange: (value: string) => void; label: string; placeholder?: string; invalid?: boolean; field?: string;
}): JSX.Element {
  return (
    <FieldCell invalid={invalid} style={useCellStyle()}>
      <input value={value} aria-label={label} placeholder={placeholder} data-agenda-input={field}
        onChange={(event) => onChange(event.target.value)} style={useInputStyle()} />
    </FieldCell>
  );
}

export function NumberField({ value, onChange, label, width = 52 }: {
  value: number; onChange: (value: number) => void; label: string; width?: number;
}): JSX.Element {
  return (
    <FieldCell style={{ ...useCellStyle(), width, flex: 'none' }}>
      <input type="number" min={1} inputMode="numeric" value={Number.isFinite(value) ? value : ''} aria-label={label}
        onChange={(event) => onChange(event.target.value === '' ? Number.NaN : Number(event.target.value))}
        style={{ ...useInputStyle(), fontVariantNumeric: 'tabular-nums' }} />
    </FieldCell>
  );
}

export interface ChoiceOption<T extends string> { value: T; label: string }

export function ChoiceField<T extends string>({ value, options, onChange, label, field, style }: {
  value: T; options: readonly ChoiceOption<T>[]; onChange: (value: T) => void; label: string; field?: string; style?: CSSProperties;
}): JSX.Element {
  const variant = useFieldVariant();
  if (variant === 'mobile') {
    return <MSelect value={value} options={options} title={label} aria-label={label} data-agenda-select={field}
      onValueChange={(next) => onChange(next as T)} style={style} />;
  }
  return (
    <FieldCell style={style}>
      <Select density="bare" value={value} options={options} aria-label={label} data-agenda-select={field}
        onValueChange={onChange} style={{ ...FIELD_INPUT_STYLE, cursor: 'pointer', alignSelf: 'stretch' }} />
    </FieldCell>
  );
}

export function CheckField({ checked, onChange, label, field }: {
  checked: boolean; onChange: (checked: boolean) => void; label: string; field?: string;
}): JSX.Element {
  return (
    <label data-agenda-check={field} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13, color: 'var(--proto-ink-2)', cursor: 'pointer' }}>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)}
        style={{ width: 14, height: 14, margin: 0, accentColor: 'var(--proto-accent)' }} />
      {label}
    </label>
  );
}

/** A small toggle pill: reminder presets, weekdays. */
export function TogglePill({ on, onClick, children, label, round = false }: {
  on: boolean; onClick: () => void; children: ReactNode; label?: string; round?: boolean;
}): JSX.Element {
  const mobile = useFieldVariant() === 'mobile';
  return (
    <button type="button" aria-pressed={on} aria-label={label} onClick={onClick} style={{
      height: mobile ? 34 : 26, minWidth: round ? (mobile ? 34 : 26) : undefined, padding: round ? 0 : '0 9px',
      borderRadius: round ? 999 : 'var(--r-chip)', fontSize: mobile ? 13.5 : 12, cursor: 'pointer', whiteSpace: 'nowrap',
      border: `1px solid ${on ? 'var(--proto-accent-border)' : 'var(--proto-line-3)'}`,
      background: on ? 'var(--proto-accent-bg)' : 'transparent', color: on ? 'var(--proto-ink)' : 'var(--proto-muted)',
      fontWeight: on ? 550 : 400,
    }}>
      {children}
    </button>
  );
}
