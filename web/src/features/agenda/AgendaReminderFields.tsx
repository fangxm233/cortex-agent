import { useState } from 'react';
import { Button } from '@/design';
import { useVocab, type Vocab } from '@/i18n';
import {
  MAX_REMINDERS, REMINDER_PRESETS, REMINDER_UNITS, customReminder, reminderLabel, toggleReminder, type ReminderUnit,
} from './agenda-form-vm';
import { ChoiceField, Field, NumberField, TogglePill } from './agenda-field-kit';

// Reminder offsets: the preset pills, any custom offsets as pills of their own, and an inline
// "amount + unit" row to add another.

const UNIT_KEY: Record<ReminderUnit, keyof Vocab> = { m: 'agUnitMinutes', h: 'agUnitHours', d: 'agUnitDays', w: 'agUnitWeeks' };

function CustomRow({ onAdd }: { onAdd: (minutes: number) => void }) {
  const L = useVocab();
  const [amount, setAmount] = useState(2);
  const [unit, setUnit] = useState<ReminderUnit>('h');
  const minutes = customReminder(amount, unit);
  return (
    <div data-agenda-custom-reminder style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <NumberField label={L.agCustom} value={amount} onChange={setAmount} />
      <ChoiceField label={L.agCustom} field="reminder-unit" value={unit} style={{ width: 100, flex: 'none' }}
        options={REMINDER_UNITS.map((u) => ({ value: u, label: L[UNIT_KEY[u]] }))} onChange={setUnit} />
      <Button size="sm" disabled={minutes === null} onClick={() => minutes !== null && onAdd(minutes)}>{L.agAddReminder}</Button>
    </div>
  );
}

export function AgendaReminderFields({ reminders, invalid, onChange }: {
  reminders: number[]; invalid: boolean; onChange: (reminders: number[]) => void;
}): JSX.Element {
  const L = useVocab();
  const [custom, setCustom] = useState(false);
  const extra = reminders.filter((m) => !REMINDER_PRESETS.includes(m));
  const full = reminders.length >= MAX_REMINDERS;
  const add = (minutes: number) => { if (!reminders.includes(minutes)) onChange(toggleReminder(reminders, minutes)); setCustom(false); };
  return (
    <Field label={L.agReminders} field="reminders" error={invalid ? L.agErrReminders : null}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        {[...REMINDER_PRESETS, ...extra].map((m) => (
          <TogglePill key={m} on={reminders.includes(m)} onClick={() => onChange(toggleReminder(reminders, m))}>{reminderLabel(m, L)}</TogglePill>
        ))}
        {!custom && !full && <TogglePill on={false} onClick={() => setCustom(true)}>{L.agCustom}…</TogglePill>}
      </div>
      {custom && <div style={{ marginTop: 7 }}><CustomRow onAdd={add} /></div>}
    </Field>
  );
}
