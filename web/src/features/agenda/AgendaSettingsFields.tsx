import { TimezoneSelect } from '@/design';
import { useVocab } from '@/i18n';
import type { AgendaSettings, AgendaSettingsPatch, AgendaTimedKind } from './agenda-types';
import { FALLBACK_REMINDERS, REMINDER_PRESETS, reminderLabel, toggleReminder } from './agenda-form-vm';
import { CheckField, Field, TogglePill, useCellStyle } from './agenda-field-kit';

// Agenda settings: default reminders per kind, the zone agents get when they name none, and
// whether reminders also go to the IM admin chat. Every change saves at once.

function ReminderDefaults({ kind, label, settings, onSave }: {
  kind: AgendaTimedKind; label: string; settings: AgendaSettings; onSave: (patch: AgendaSettingsPatch) => void;
}) {
  const L = useVocab();
  // A server older than the kind has no row for it yet: show the fallback the editor uses too.
  const current = settings.defaultReminders[kind] ?? FALLBACK_REMINDERS[kind];
  const extra = current.filter((m) => !REMINDER_PRESETS.includes(m));
  return (
    <div data-agenda-default-reminders={kind} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span style={{ fontSize: 12, color: 'var(--proto-ink-2)' }}>{label}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {[...REMINDER_PRESETS, ...extra].map((m) => (
          <TogglePill key={m} on={current.includes(m)}
            onClick={() => onSave({ defaultReminders: { [kind]: toggleReminder(current, m) } })}>{reminderLabel(m, L)}</TogglePill>
        ))}
      </div>
    </div>
  );
}

export function AgendaSettingsFields({ settings, onSave }: {
  settings: AgendaSettings | undefined; onSave: (patch: AgendaSettingsPatch) => void;
}): JSX.Element | null {
  const L = useVocab();
  const cellStyle = useCellStyle();
  if (!settings) return null;
  return (
    <div data-agenda-settings style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Field label={L.agDefaultReminders}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <ReminderDefaults kind="event" label={L.agEventsLabel} settings={settings} onSave={onSave} />
          <ReminderDefaults kind="deadline" label={L.agDeadlinesLabel} settings={settings} onSave={onSave} />
          <ReminderDefaults kind="milestone" label={L.agMilestonesLabel} settings={settings} onSave={onSave} />
        </div>
      </Field>
      <Field label={L.agAgentTimezone}>
        <TimezoneSelect value={settings.defaultTimezone} cellStyle={cellStyle} aria-label={L.agAgentTimezone}
          onValueChange={(defaultTimezone) => onSave({ defaultTimezone })} />
      </Field>
      <CheckField field="im-reminders" label={L.agImReminders} checked={settings.imReminders}
        onChange={(imReminders) => onSave({ imReminders })} />
    </div>
  );
}
