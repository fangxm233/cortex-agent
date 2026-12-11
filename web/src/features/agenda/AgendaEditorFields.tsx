import type { CSSProperties } from 'react';
import { DateField, FieldCell, SegmentedControl, TimeField, TimezoneSelect } from '@/design';
import { useVocab, type Vocab } from '@/i18n';
import type { AgendaKind, AgendaSettings, AgendaTimedKind } from './agenda-types';
import { changeKind, changeStart, type AgendaForm, type FormError } from './agenda-form-vm';
import {
  CheckField, ChoiceField, Field, TextField, useCellStyle, useFieldVariant, useInputStyle, type ChoiceOption,
} from './agenda-field-kit';
import { AgendaReminderFields } from './AgendaReminderFields';
import { AgendaRepeatFields } from './AgendaRepeatFields';

/** Fits a 12-hour clock (`10:00 AM`) as well as a 24-hour one, with the picker icon. */
const TIME_WIDTH = 122;

// The editor's fields, shared by the desktop side panel and the mobile sheet (the variant context
// picks the density). Pure: the form comes in, a new form goes out. A memo shows only its title,
// project and notes; switching it to a timed kind brings the time fields back, already filled in.

export interface AgendaEditorFieldsProps {
  form: AgendaForm;
  errors: FormError[];
  /** Show "required"-type errors (after a save attempt); range errors always show. */
  showRequired: boolean;
  projects: ChoiceOption<string>[];
  settings?: AgendaSettings;
  onChange: (form: AgendaForm) => void;
}

const ERROR_KEY: Partial<Record<FormError, keyof Vocab>> = {
  title: 'agErrTitle', start: 'agErrStart', end: 'agErrEnd', timezone: 'agErrTimezone', notes: 'agErrNotes',
};

function useErrorText(errors: FormError[], showRequired: boolean) {
  const L = useVocab();
  return (field: FormError): string | null => {
    if (!errors.includes(field) || (field === 'title' && !showRequired)) return null;
    const key = ERROR_KEY[field];
    return key ? L[key] : null;
  };
}

function KindRow({ form, settings, onChange }: Pick<AgendaEditorFieldsProps, 'form' | 'settings' | 'onChange'>) {
  const L = useVocab();
  const mobile = useFieldVariant() === 'mobile';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <SegmentedControl<AgendaKind> ariaLabel={L.agKind} value={form.kind} optionDataAttr="data-agenda-kind" style={{ flex: 1 }} fill
        size={mobile ? 'md' : 'sm'} onChange={(kind) => onChange(changeKind(form, kind, settings))}
        options={[
          { value: 'event', label: L.agKindEvent }, { value: 'deadline', label: L.agKindDeadline },
          { value: 'milestone', label: L.agKindMilestone }, { value: 'memo', label: L.agKindMemo },
        ]} />
      {form.kind !== 'memo' && <CheckField field="all-day" label={L.agAllDay} checked={form.allDay} onChange={(allDay) => onChange({ ...form, allDay })} />}
    </div>
  );
}

const PAIR: CSSProperties = { display: 'flex', gap: 6 };

/** An event starts, a deadline is due, a milestone simply happens. */
const START_LABEL: Record<AgendaTimedKind, keyof Vocab> = { event: 'agStart', deadline: 'agDue', milestone: 'agWhen' };

function StartRow({ form, kind, onChange, error }: Pick<AgendaEditorFieldsProps, 'form' | 'onChange'> & { kind: AgendaTimedKind; error: string | null }) {
  const L = useVocab();
  const cell = useCellStyle();
  const label = L[START_LABEL[kind]];
  return (
    <Field label={label} field="start" error={error}>
      <div style={PAIR}>
        <DateField aria-label={label} value={form.startDate} invalid={!!error} cellStyle={{ ...cell, flex: 1 }}
          onValueChange={(date) => onChange(changeStart(form, date, form.startTime))} />
        {!form.allDay && <TimeField aria-label={label} value={form.startTime} invalid={!!error} cellStyle={{ ...cell, width: TIME_WIDTH, flex: 'none' }}
          onValueChange={(time) => onChange(changeStart(form, form.startDate, time))} />}
      </div>
    </Field>
  );
}

function EndRow({ form, onChange, error }: Pick<AgendaEditorFieldsProps, 'form' | 'onChange'> & { error: string | null }) {
  const L = useVocab();
  const cell = useCellStyle();
  if (!form.hasEnd) {
    return <button type="button" data-agenda-add-end onClick={() => onChange({ ...form, hasEnd: true })} style={LINK}>{L.agAddEnd}</button>;
  }
  return (
    <Field label={L.agEnd} field="end" error={error}>
      <div style={PAIR}>
        <DateField aria-label={L.agEnd} value={form.endDate} invalid={!!error} cellStyle={{ ...cell, flex: 1 }}
          onValueChange={(endDate) => onChange({ ...form, endDate })} />
        {!form.allDay && <TimeField aria-label={L.agEnd} value={form.endTime} invalid={!!error} cellStyle={{ ...cell, width: TIME_WIDTH, flex: 'none' }}
          onValueChange={(endTime) => onChange({ ...form, endTime })} />}
      </div>
      <button type="button" onClick={() => onChange({ ...form, hasEnd: false })} style={{ ...LINK, marginTop: 4 }}>{L.agRemoveEnd}</button>
    </Field>
  );
}

const LINK: CSSProperties = {
  alignSelf: 'flex-start', border: 0, padding: 0, background: 'transparent', fontSize: 12, color: 'var(--proto-accent)', cursor: 'pointer',
};

function NotesField({ form, onChange, error }: Pick<AgendaEditorFieldsProps, 'form' | 'onChange'> & { error: string | null }) {
  const L = useVocab();
  const input = useInputStyle();
  return (
    <Field label={L.agNotes} field="notes" error={error}>
      <FieldCell invalid={!!error} style={{ height: 'auto', minHeight: 72, padding: '8px 12px', alignItems: 'stretch' }}>
        <textarea value={form.notes} aria-label={L.agNotes} placeholder={L.agNotesPh} rows={3}
          onChange={(event) => onChange({ ...form, notes: event.target.value })}
          style={{ ...input, height: 'auto', resize: 'vertical', lineHeight: 1.5 }} />
      </FieldCell>
    </Field>
  );
}

type ErrorText = (field: FormError) => string | null;

/** Everything about when: a timed kind's start (and an event's end), zone, repeat, reminders, place. */
function TimedFields({ form, kind, errors, errorText, settings, onChange }: Pick<AgendaEditorFieldsProps, 'form' | 'errors' | 'settings' | 'onChange'> & {
  kind: AgendaTimedKind; errorText: ErrorText;
}) {
  const L = useVocab();
  return (
    <>
      <StartRow form={form} kind={kind} onChange={onChange} error={errorText('start')} />
      {kind === 'event' && <EndRow form={form} onChange={onChange} error={errorText('end')} />}
      <Field label={L.agTimezone} field="timezone" error={errorText('timezone')}>
        <TimezoneSelect value={form.timezone} defaultTimeZone={settings?.defaultTimezone} cellStyle={useCellStyle()}
          onValueChange={(timezone) => onChange({ ...form, timezone })} />
      </Field>
      <AgendaRepeatFields repeat={form.repeat} startDate={form.startDate} errors={errors}
        onChange={(repeat) => onChange({ ...form, repeat })} />
      <AgendaReminderFields reminders={form.reminders} invalid={errors.includes('reminders')}
        onChange={(reminders) => onChange({ ...form, reminders })} />
      <Field label={L.agLocation} field="location">
        <TextField field="location" label={L.agLocation} placeholder={L.agLocationPh} value={form.location}
          onChange={(location) => onChange({ ...form, location })} />
      </Field>
    </>
  );
}

export function AgendaEditorFields({ form, errors, showRequired, projects, settings, onChange }: AgendaEditorFieldsProps): JSX.Element {
  const L = useVocab();
  const errorText = useErrorText(errors, showRequired);
  return (
    <div data-agenda-editor-fields style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <KindRow form={form} settings={settings} onChange={onChange} />
      <Field label={L.agFieldTitle} field="title" error={errorText('title')}>
        <TextField field="title" label={L.agFieldTitle} placeholder={L.agTitlePh} value={form.title} invalid={!!errorText('title')}
          onChange={(title) => onChange({ ...form, title })} />
      </Field>
      {form.kind !== 'memo' && <TimedFields form={form} kind={form.kind} errors={errors} errorText={errorText} settings={settings} onChange={onChange} />}
      <Field label={L.agProject} field="project">
        <ChoiceField label={L.agProject} field="project" value={form.projectId} options={projects}
          onChange={(projectId) => onChange({ ...form, projectId })} />
      </Field>
      <NotesField form={form} onChange={onChange} error={errorText('notes')} />
    </div>
  );
}
