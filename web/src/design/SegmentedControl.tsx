import type { CSSProperties, ReactNode } from 'react';
import { MENU_FOCUS } from './MenuChrome';

// A recessed track holding a raised active option. The active option is lifted, not tinted: the
// accent is reserved for focus and state. `md` matches the 36px field cells of a modal form; `sm`
// sits in a toolbar beside 28px icon buttons. `fill` stretches the options across the track.

export type SegmentedSize = 'sm' | 'md';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  size?: SegmentedSize;
  fill?: boolean;
  disabled?: boolean;
  /** Data attribute set to each option's value, so call sites and tests can address an option. */
  optionDataAttr?: `data-${string}`;
  style?: CSSProperties;
}

const OPTION_HEIGHT: Record<SegmentedSize, number> = { sm: 22, md: 30 };

const TRACK: CSSProperties = {
  display: 'flex',
  gap: 2,
  padding: 3,
  borderRadius: 'var(--r-control)',
  background: 'var(--proto-line-2)',
};

function optionStyle(selected: boolean, size: SegmentedSize, fill: boolean, disabled: boolean): CSSProperties {
  return {
    flex: fill ? 1 : 'none',
    height: OPTION_HEIGHT[size],
    padding: size === 'sm' ? '0 9px' : '0 10px',
    border: 0,
    borderRadius: 'calc(var(--r-control) - 3px)',
    textAlign: 'center',
    whiteSpace: 'nowrap',
    fontSize: size === 'sm' ? 12.5 : 13,
    fontWeight: selected ? 550 : 400,
    color: selected ? 'var(--proto-ink)' : 'var(--proto-muted)',
    background: selected ? 'var(--segment-active-bg)' : 'transparent',
    boxShadow: selected ? 'var(--segment-active-shadow)' : 'none',
    cursor: disabled ? 'default' : 'pointer',
  };
}

export function SegmentedControl<T extends string>({
  value, options, onChange, ariaLabel, size = 'md', fill = false, disabled = false, optionDataAttr, style,
}: SegmentedControlProps<T>): JSX.Element {
  return (
    <div role="group" aria-label={ariaLabel} style={{ ...TRACK, ...style }}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button key={option.value} type="button" className={MENU_FOCUS} disabled={disabled}
            aria-pressed={selected} title={option.title}
            {...(optionDataAttr ? { [optionDataAttr]: option.value } : {})}
            onClick={disabled ? undefined : () => onChange(option.value)}
            style={optionStyle(selected, size, fill, disabled)}>
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
