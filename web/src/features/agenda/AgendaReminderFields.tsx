import { forwardRef, useState, type ButtonHTMLAttributes } from 'react';
import { ActionMenu, Button } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useVocab } from '@/i18n';
import {
  MAX_REMINDERS, REMINDER_PRESETS, REMINDER_UNITS, addReminder, customReminder, reminderLabel, removeReminder, unitName, type ReminderUnit,
} from './agenda-rules-vm';
import { ChoiceField, NumberField, useFieldVariant } from './agenda-field-kit';
import { PropRow, RowNote } from './agenda-editor-kit';
import { BellGlyph, CloseGlyph } from './AgendaGlyphs';

// The reminders row: each offset a chip with ✕, then ＋ for a menu of the presets not set yet and
// a custom "amount + unit" line under them.

const AddButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { empty: boolean }>(function AddButton({ empty, ...rest }, ref) {
  const L = useVocab();
  return (
    <button ref={ref} type="button" {...rest} className={`${MENU_FOCUS} hover:text-proto-ink`} style={{
      height: 24, minWidth: 24, padding: empty ? '0 2px' : '0 6px', borderRadius: 6, font: 'inherit', fontSize: empty ? 'inherit' : 12, cursor: 'pointer',
      border: empty ? 0 : '1px dashed var(--proto-line-3)', background: 'transparent', color: empty ? 'var(--proto-faint)' : 'var(--proto-muted)',
    }}>{empty ? L.agAddReminder : '＋'}</button>
  );
});

function Chip({ minutes, onRemove }: { minutes: number; onRemove: () => void }) {
  const L = useVocab();
  const label = reminderLabel(minutes, L);
  const mobile = useFieldVariant() === 'mobile';
  return (
    <span data-agenda-reminder={minutes} style={{
      display: 'inline-flex', alignItems: 'center', gap: 2, height: mobile ? 28 : 22, padding: '0 2px 0 7px', borderRadius: 6,
      background: 'var(--proto-accent-bg)', color: 'var(--proto-ink)', fontSize: mobile ? 13.5 : 12, whiteSpace: 'nowrap',
    }}>
      {label}
      <button type="button" aria-label={fmt(L.agRemoveReminder, { label })} onClick={onRemove} className={MENU_FOCUS} style={{
        display: 'grid', placeItems: 'center', width: mobile ? 24 : 18, height: mobile ? 24 : 18, border: 0, borderRadius: 4, padding: 0,
        background: 'transparent', color: 'var(--proto-muted)', cursor: 'pointer',
      }}><CloseGlyph size={8} /></button>
    </span>
  );
}

function CustomLine({ onAdd }: { onAdd: (minutes: number) => void }) {
  const L = useVocab();
  const [amount, setAmount] = useState(3);
  const [unit, setUnit] = useState<ReminderUnit>('d');
  const minutes = customReminder(amount, unit);
  return (
    <div data-agenda-custom-reminder style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 4px 2px', borderTop: '1px solid var(--proto-line)', marginTop: 4 }}>
      <NumberField label={L.agCustom} value={amount} onChange={setAmount} />
      <ChoiceField label={L.agCustom} field="reminder-unit" value={unit} style={{ width: 82, flex: 'none' }}
        options={REMINDER_UNITS.map((u) => ({ value: u, label: unitName(u, L) }))} onChange={setUnit} />
      <Button size="sm" disabled={minutes === null} onClick={() => minutes !== null && onAdd(minutes)}>{L.agAdd}</Button>
    </div>
  );
}

export function AgendaReminderFields({ reminders, invalid, onChange }: {
  reminders: number[]; invalid: boolean; onChange: (reminders: number[]) => void;
}): JSX.Element {
  const L = useVocab();
  const [open, setOpen] = useState(false);
  const add = (minutes: number) => { onChange(addReminder(reminders, minutes)); setOpen(false); };
  const items = REMINDER_PRESETS.filter((m) => !reminders.includes(m))
    .map((m) => ({ key: String(m), label: reminderLabel(m, L), onSelect: () => onChange(addReminder(reminders, m)) }));
  return <>
    <PropRow icon={<BellGlyph />} field="reminders">
      {reminders.map((m) => <Chip key={m} minutes={m} onRemove={() => onChange(removeReminder(reminders, m))} />)}
      {reminders.length < MAX_REMINDERS && <ActionMenu label={L.agAddReminder} items={items} width={220} align="start" layer="modal" open={open} onOpenChange={setOpen}
        footer={<CustomLine onAdd={add} />}
        trigger={<AddButton empty={!reminders.length} aria-label={L.agAddReminder} data-agenda-add-reminder />} />}
    </PropRow>
    {invalid && <RowNote>{L.agErrReminders}</RowNote>}
  </>;
}
