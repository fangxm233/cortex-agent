import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { addDays } from '@/lib/zoned-time';
import { monthGrid, monthOfKey, sameMonth, shiftMonth, type MonthCursor, type WeekStart } from '@/lib/month-grid';
import { MENU_FOCUS } from './MenuChrome';
import { Popover, type PopoverProps } from './Popover';

// A date picker in a popover: the month as a small grid (the same whole-week grid as the agenda's
// month view), ‹ › to page months, today marked, the picked day filled. Arrow keys move the
// focused day across weeks and months; picking a day closes it.

export interface DatePopoverLabels {
  /** Narrow weekday names, Sunday first. */
  weekdays: string[];
  title: (month: MonthCursor) => string;
  prev: string;
  next: string;
}

export interface DatePopoverProps extends Pick<PopoverProps, 'align' | 'side' | 'layer'> {
  /** 'YYYY-MM-DD'; '' opens on today. */
  value: string;
  onChange: (date: string) => void;
  trigger: ReactNode;
  weekStart: WeekStart;
  today: string;
  labels: DatePopoverLabels;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const CELL = 26;
const STEP: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

function NavButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className={`${MENU_FOCUS} hover:bg-proto-line-2`}
      style={{ width: 24, height: 24, border: 0, borderRadius: 6, background: 'transparent', color: 'var(--proto-muted)', cursor: 'pointer', fontSize: 14 }}>
      {children}
    </button>
  );
}

function dayStyle(selected: boolean, today: boolean, inMonth: boolean) {
  return {
    width: CELL, height: CELL - 2, border: 0, borderRadius: 6, padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12,
    fontVariantNumeric: 'tabular-nums' as const, fontWeight: today || selected ? 650 : 400,
    background: selected ? 'var(--proto-accent)' : 'transparent',
    color: selected ? 'var(--ink-solid-fg)' : today ? 'var(--proto-accent)' : inMonth ? 'var(--proto-ink-2)' : 'var(--proto-faint)',
  };
}

function Calendar({ value, today, weekStart, labels, onPick }: Pick<DatePopoverProps, 'value' | 'today' | 'weekStart' | 'labels'> & { onPick: (date: string) => void }) {
  const [focus, setFocus] = useState(value || today);
  const [cursor, setCursor] = useState<MonthCursor>(() => monthOfKey(value || today));
  const grid = monthGrid(cursor, weekStart, today);
  useEffect(() => {
    document.querySelector<HTMLButtonElement>(`[data-date-cell="${focus}"]`)?.focus({ preventScroll: true });
  }, [focus, cursor]);
  const move = (date: string) => { setFocus(date); if (!sameMonth(monthOfKey(date), cursor)) setCursor(monthOfKey(date)); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[event.key];
    if (step === undefined) return;
    event.preventDefault();
    move(addDays(focus, step));
  };
  return (
    <div data-date-popover style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '0 2px 2px' }}>
        <b style={{ flex: 1, fontSize: 12.5, fontWeight: 620, color: 'var(--proto-ink)' }}>{labels.title(cursor)}</b>
        <NavButton label={labels.prev} onClick={() => setCursor(shiftMonth(cursor, -1))}>‹</NavButton>
        <NavButton label={labels.next} onClick={() => setCursor(shiftMonth(cursor, 1))}>›</NavButton>
      </div>
      <div role="grid" onKeyDown={onKeyDown} style={{ display: 'grid', gridTemplateColumns: `repeat(7, ${CELL}px)`, gap: 1, textAlign: 'center' }}>
        {Array.from({ length: 7 }, (_, i) => (
          <span key={i} aria-hidden="true" style={{ fontSize: 11, lineHeight: '22px', color: 'var(--proto-faint)' }}>{labels.weekdays[(weekStart + i) % 7]}</span>
        ))}
        {grid.map((day) => (
          <button key={day.date} type="button" data-date-cell={day.date} aria-pressed={day.date === value} tabIndex={day.date === focus ? 0 : -1}
            className={`${MENU_FOCUS} ${day.date === value ? '' : 'hover:bg-proto-line-2'}`} onClick={() => onPick(day.date)}
            style={dayStyle(day.date === value, day.today, day.inMonth)}>{day.day}</button>
        ))}
      </div>
    </div>
  );
}

export function DatePopover({ value, onChange, trigger, open, onOpenChange, ...props }: DatePopoverProps): JSX.Element {
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const setOpen = (next: boolean) => { setOwnOpen(next); onOpenChange?.(next); };
  return (
    <Popover trigger={trigger} open={isOpen} onOpenChange={setOpen} align={props.align ?? 'start'} side={props.side} layer={props.layer}>
      {isOpen && <Calendar value={value} today={props.today} weekStart={props.weekStart} labels={props.labels}
        onPick={(date) => { onChange(date); setOpen(false); }} />}
    </Popover>
  );
}
