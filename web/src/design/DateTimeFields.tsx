import type { CSSProperties, InputHTMLAttributes, ReactNode } from 'react';

// Form field cells for a modal or sheet form, plus date and time fields over the native inputs.
// The native picker is what each shell (WebView2, WebKitGTK, Android WebView, browsers) already
// does well; this layer only gives the input the cell chrome and the UI face. Values stay in the
// input's own wire format: 'YYYY-MM-DD' for a date, 'HH:mm' (24h) for a time.

export type FieldSize = 'sm' | 'md';

const FIELD_HEIGHT: Record<FieldSize, number> = { sm: 30, md: 36 };

// Longhands rather than a `font` shorthand, so a field's `tabular-nums` is not reset by it.
export const FIELD_TEXT_STYLE: CSSProperties = {
  fontFamily: 'var(--font-ui)', fontSize: 13.5, fontWeight: 400, color: 'var(--proto-ink)',
};

export function fieldCellStyle(size: FieldSize = 'md'): CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    height: FIELD_HEIGHT[size],
    boxSizing: 'border-box',
    border: '1px solid var(--proto-line-4)',
    background: 'var(--material-control-bg)',
    borderRadius: 'var(--r-control)',
    padding: size === 'sm' ? '0 9px' : '0 12px',
    minWidth: 0,
  };
}

/** An input that disappears into its cell: the cell owns the box. */
export const FIELD_INPUT_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  height: '100%',
  border: 'none',
  background: 'transparent',
  outline: 'none',
  ...FIELD_TEXT_STYLE,
};

export function FieldCell({ size = 'md', invalid = false, style, children, ...rest }: {
  size?: FieldSize;
  invalid?: boolean;
  style?: CSSProperties;
  children: ReactNode;
} & Partial<Record<`data-${string}`, string | boolean>>): JSX.Element {
  const border = invalid ? { borderColor: 'var(--proto-danger)' } : null;
  return <div {...rest} style={{ ...fieldCellStyle(size), ...border, ...style }}>{children}</div>;
}

type NativeProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'size'>;

export interface DateTimeFieldProps extends NativeProps {
  value: string;
  onValueChange: (value: string) => void;
  size?: FieldSize;
  invalid?: boolean;
  cellStyle?: CSSProperties;
}

function NativeField({ type, value, onValueChange, size, invalid, cellStyle, style, ...rest }: DateTimeFieldProps & {
  type: 'date' | 'time';
}): JSX.Element {
  return (
    <FieldCell size={size} invalid={invalid} style={cellStyle}>
      <input {...rest} type={type} value={value} onChange={(event) => onValueChange(event.target.value)}
        style={{ ...FIELD_INPUT_STYLE, fontVariantNumeric: 'tabular-nums', ...style }} />
    </FieldCell>
  );
}

export function DateField(props: DateTimeFieldProps): JSX.Element {
  return <NativeField {...props} type="date" />;
}

export function TimeField(props: DateTimeFieldProps): JSX.Element {
  return <NativeField step={60} {...props} type="time" />;
}
