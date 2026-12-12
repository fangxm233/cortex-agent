import { IconButton, TimezoneSelect } from '@/design';
import { useVocab, type Vocab } from '@/i18n';
import type { AgendaKind, AgendaSettings, AgendaSettingsPatch } from './agenda-types';
import { FALLBACK_REMINDERS } from './agenda-form-vm';
import { REMINDER_PRESETS, addReminder, reminderLabel, removeReminder } from './agenda-rules-vm';
import { CheckField, Field, FieldVariantContext, TogglePill, useCellStyle } from './agenda-field-kit';
import { CloseGlyph } from './AgendaGlyphs';

// Agenda settings: default reminders per kind, the zone agents get when they name none, and
// whether reminders also go to the IM admin chat. Every change saves at once. On the desktop they
// sit in the sheet's side panel, opened from the ⋯ menu.

const KIND_LABEL: Record<AgendaKind, keyof Vocab> = { event: 'agEventsLabel', task: 'agTasksLabel' };

function ReminderDefaults({ kind, settings, onSave }: {
  kind: AgendaKind; settings: AgendaSettings; onSave: (patch: AgendaSettingsPatch) => void;
}) {
  const L = useVocab();
  // A server older than the kind has no row for it yet: show the fallback the editor uses too.
  const current = settings.defaultReminders[kind] ?? FALLBACK_REMINDERS[kind];
  const extra = current.filter((m) => !REMINDER_PRESETS.includes(m));
  const toggle = (m: number) => (current.includes(m) ? removeReminder(current, m) : addReminder(current, m));
  return (
    <div data-agenda-default-reminders={kind} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <span style={{ fontSize: 12, color: 'var(--proto-ink-2)' }}>{L[KIND_LABEL[kind]]}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {[...REMINDER_PRESETS, ...extra].map((m) => (
          <TogglePill key={m} on={current.includes(m)}
            onClick={() => onSave({ defaultReminders: { [kind]: toggle(m) } })}>{reminderLabel(m, L)}</TogglePill>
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
          <ReminderDefaults kind="event" settings={settings} onSave={onSave} />
          <ReminderDefaults kind="task" settings={settings} onSave={onSave} />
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

/** The desktop side panel: a title with a close button over the fields. */
export function AgendaSettingsPanel({ settings, onSave, onClose }: {
  settings: AgendaSettings | undefined; onSave: (patch: AgendaSettingsPatch) => void; onClose: () => void;
}): JSX.Element {
  const L = useVocab();
  return (
    <div data-agenda-settings-panel style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', padding: '12px 10px 8px 16px', flex: 'none' }}>
        <span style={{ fontSize: 14, fontWeight: 620, color: 'var(--proto-ink)' }}>{L.agSettings}</span>
        <IconButton label={L.cmClose} size={26} onClick={onClose} style={{ marginLeft: 'auto' }}><CloseGlyph size={12} /></IconButton>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 16px 16px' }}>
        <FieldVariantContext.Provider value="desktop">
          <AgendaSettingsFields settings={settings} onSave={onSave} />
        </FieldVariantContext.Provider>
      </div>
    </div>
  );
}
