import { forwardRef, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { DatePopover, NativePickerToken, TimePopover, TOKEN_STYLE, type DatePopoverLabels } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useLang, useVocab } from '@/i18n';
import { deviceTimeZone, zonedDateKey } from '@/lib/zoned-time';
import { monthTitle, weekStartFor } from './agenda-vm';
import { useFieldVariant } from './agenda-field-kit';

// Dates and times as tokens in the app's own format ("12月14日 周一", "23:59"). On the desktop a
// token opens the mini calendar or the typeable time list; on a phone it opens the system picker.

export function useDateLabels(): DatePopoverLabels {
  const L = useVocab();
  return { weekdays: L.agWeekdaysNarrow.split(','), title: (month) => monthTitle(month, L), prev: L.agPrevMonth, next: L.agNextMonth };
}

/** A token-looking button that can anchor a popover. */
export const TokenButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(function TokenButton({ style, className, ...rest }, ref) {
  return <button ref={ref} type="button" className={`${MENU_FOCUS} hover:bg-proto-line ${className ?? ''}`} style={{ ...TOKEN_STYLE, ...style }} {...rest} />;
});

interface TokenProps {
  value: string;
  onChange: (value: string) => void;
  label: string;
  children: ReactNode;
  style?: CSSProperties;
  /** For tests and call sites: `data-agenda-token`. */
  token?: string;
}

export function DateToken({ value, onChange, label, children, style, token }: TokenProps): JSX.Element {
  const labels = useDateLabels();
  const weekStart = weekStartFor(useLang());
  const mobile = useFieldVariant() === 'mobile';
  if (mobile) return <NativePickerToken type="date" value={value} onChange={onChange} label={label} style={style}>{children}</NativePickerToken>;
  return (
    <DatePopover value={value} onChange={onChange} weekStart={weekStart} today={zonedDateKey(Date.now(), deviceTimeZone())} labels={labels} layer="modal"
      trigger={<TokenButton aria-label={label} data-agenda-token={token} style={style}>{children}</TokenButton>} />
  );
}

export function TimeToken({ value, onChange, label, children, style, token }: TokenProps): JSX.Element {
  const mobile = useFieldVariant() === 'mobile';
  if (mobile) return <NativePickerToken type="time" value={value} onChange={onChange} label={label} style={style}>{children}</NativePickerToken>;
  return (
    <TimePopover value={value} onChange={onChange} label={label} layer="modal"
      trigger={<TokenButton aria-label={label} data-agenda-token={token} style={style}>{children}</TokenButton>} />
  );
}
