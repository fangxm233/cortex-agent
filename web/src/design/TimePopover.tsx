import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { clockSlots, parseClockInput } from '@/i18n/clock-input';
import { MENU_FOCUS } from './MenuChrome';
import { Popover, type PopoverProps } from './Popover';

// A time picker in a popover: a field to type any time ("930", "9pm", "下午3点") over a list of
// quarter-hour slots scrolled to the current one. Enter takes the typed time, a click takes a slot;
// arrow keys in the field walk the slots.

export interface TimePopoverProps extends Pick<PopoverProps, 'align' | 'side' | 'layer'> {
  /** 'HH:mm'. */
  value: string;
  onChange: (clock: string) => void;
  trigger: ReactNode;
  /** The field's accessible name. */
  label: string;
  step?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/** The slot at or just before a time, so the list opens where the time sits. */
function nearestSlot(slots: string[], clock: string): number {
  const at = slots.findIndex((slot) => slot > clock);
  return at === -1 ? slots.length - 1 : Math.max(0, at - 1);
}

/** The typed text, the highlighted slot, and the keys that move between them. */
function usePickerState(value: string, step: number, onPick: (clock: string) => void) {
  const slots = useMemo(() => clockSlots(step), [step]);
  const [text, setText] = useState(value);
  const [active, setActive] = useState(() => nearestSlot(slots, value));
  const typed = parseClockInput(text);
  const type = (next: string) => {
    setText(next);
    const clock = parseClockInput(next);
    if (clock) setActive(nearestSlot(slots, clock));
  };
  const walk = (delta: number) => {
    const next = Math.min(slots.length - 1, Math.max(0, active + delta));
    setActive(next);
    setText(slots[next]);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const arrow = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (arrow) { event.preventDefault(); walk(arrow); return; }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (typed) onPick(typed);
  };
  return { slots, text, active, typed, type, onKeyDown };
}

function SlotList({ slots, active, value, label, onPick }: { slots: string[]; active: number; value: string; label: string; onPick: (clock: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector(`[data-time-slot="${slots[active]}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, slots]);
  useEffect(() => {
    list.current?.querySelector(`[data-time-slot="${slots[active]}"]`)?.scrollIntoView({ block: 'center' });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, on open
  return (
    <div ref={list} role="listbox" aria-label={label} style={{ maxHeight: 196, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
      {slots.map((slot, i) => (
        <button key={slot} type="button" role="option" aria-selected={slot === value} data-time-slot={slot} tabIndex={-1}
          className={`${MENU_FOCUS} hover:bg-proto-line-2`} onClick={() => onPick(slot)}
          style={{
            border: 0, borderRadius: 6, padding: '4px 8px', textAlign: 'left', cursor: 'pointer', font: 'inherit', fontSize: 12.5,
            fontVariantNumeric: 'tabular-nums', background: i === active ? 'var(--proto-line-2)' : 'transparent',
            color: slot === value ? 'var(--proto-accent)' : 'var(--proto-ink-2)', fontWeight: slot === value ? 620 : 400,
          }}>{slot}</button>
      ))}
    </div>
  );
}

function Picker({ value, label, step, onPick }: { value: string; label: string; step: number; onPick: (clock: string) => void }) {
  const state = usePickerState(value, step, onPick);
  return (
    <div data-time-popover style={{ width: 132, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <input autoFocus value={state.text} aria-label={label} aria-invalid={!state.typed || undefined} inputMode="text" spellCheck={false}
        onChange={(event) => state.type(event.target.value)} onKeyDown={state.onKeyDown}
        style={{
          height: 28, boxSizing: 'border-box', padding: '0 8px', borderRadius: 6, font: 'inherit', fontSize: 13, fontVariantNumeric: 'tabular-nums',
          border: `1px solid ${state.typed ? 'var(--proto-line-3)' : 'var(--proto-danger)'}`, background: 'var(--proto-card)', color: 'var(--proto-ink)', outline: 'none',
        }} />
      <SlotList slots={state.slots} active={state.active} value={value} label={label} onPick={onPick} />
    </div>
  );
}

export function TimePopover({ value, onChange, trigger, label, step = 15, open, onOpenChange, ...placement }: TimePopoverProps): JSX.Element {
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const setOpen = (next: boolean) => { setOwnOpen(next); onOpenChange?.(next); };
  return (
    <Popover trigger={trigger} open={isOpen} onOpenChange={setOpen} align={placement.align ?? 'start'} side={placement.side} layer={placement.layer}>
      {isOpen && <Picker value={value} label={label} step={step} onPick={(clock) => { onChange(clock); setOpen(false); }} />}
    </Popover>
  );
}
