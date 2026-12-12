import type { ReactNode } from 'react';
import { ActionMenu, SegmentedControl } from '@/design';
import { useVocab, type Vocab } from '@/i18n';
import type { AgendaKind, AgendaSettings } from './agenda-types';
import { MAX_TITLE, changeKind, type AgendaForm, type FormError } from './agenda-form-vm';
import { ChoiceField, useFieldVariant, type ChoiceOption } from './agenda-field-kit';
import { MenuText, PropRow, RowNote, useBareInput } from './agenda-editor-kit';
import { FolderGlyph, NotesGlyph, PlaceGlyph } from './AgendaGlyphs';
import { AgendaReminderFields } from './AgendaReminderFields';
import { AgendaRepeatFields } from './AgendaRepeatFields';
import { AgendaTimeRows } from './AgendaTimeRows';

// The editor's body, shared by the desktop side panel and the mobile sheet (the variant context
// picks the density): the kind switch, a large title, then one row per property — when, zone,
// repeat, reminders, place, project, notes — each an icon and its value. An undated task keeps
// only the text rows. Pure: the form comes in, a new form goes out.

export interface AgendaEditorFieldsProps {
  form: AgendaForm;
  errors: FormError[];
  /** Show "required"-type errors (after a save attempt); range errors always show. */
  showRequired: boolean;
  projects: ChoiceOption<string>[];
  settings?: AgendaSettings;
  onChange: (form: AgendaForm) => void;
  /** Drawn at the kind switch's right (the desktop panel's close button). */
  aside?: ReactNode;
  /** Under the notes (who created the item, the session it wakes). */
  footer?: ReactNode;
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

type Part = Pick<AgendaEditorFieldsProps, 'form' | 'onChange'>;

function KindSwitch({ form, settings, onChange, aside }: Part & Pick<AgendaEditorFieldsProps, 'settings' | 'aside'>) {
  const L = useVocab();
  const mobile = useFieldVariant() === 'mobile';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
      <SegmentedControl<AgendaKind> ariaLabel={L.agKind} value={form.kind} optionDataAttr="data-agenda-kind" size={mobile ? 'md' : 'sm'}
        onChange={(kind) => onChange(changeKind(form, kind, settings))}
        options={[{ value: 'event', label: L.agKindEvent }, { value: 'task', label: L.agKindTask }]} />
      {aside && <div style={{ marginLeft: 'auto' }}>{aside}</div>}
    </div>
  );
}

function TitleInput({ form, onChange, error }: Part & { error: string | null }) {
  const L = useVocab();
  const mobile = useFieldVariant() === 'mobile';
  return <>
    <input value={form.title} aria-label={L.agFieldTitle} placeholder={L.agTitlePh} maxLength={MAX_TITLE} data-agenda-input="title"
      aria-invalid={!!error || undefined} autoFocus={!mobile && !form.title}
      onChange={(event) => onChange({ ...form, title: event.target.value })}
      style={{
        width: '100%', boxSizing: 'border-box', border: 0, outline: 'none', background: 'transparent', padding: '6px 0 8px', margin: '4px 0 6px',
        borderBottom: `1px solid ${error ? 'var(--proto-danger)' : 'var(--proto-line)'}`, font: 'inherit', fontSize: mobile ? 19 : 17, fontWeight: 650,
        color: 'var(--proto-ink)',
      }} />
    {error && <div role="alert" style={{ margin: '-2px 0 4px', fontSize: 11.5, color: 'var(--proto-danger)' }}>{error}</div>}
  </>;
}

function ProjectRow({ form, onChange, projects }: Part & { projects: ChoiceOption<string>[] }) {
  const L = useVocab();
  const mobile = useFieldVariant() === 'mobile';
  const current = projects.find((p) => p.value === form.projectId);
  const pick = (projectId: string) => onChange({ ...form, projectId });
  const items = projects.map((p) => ({ key: p.value || 'none', label: p.label, checked: p.value === form.projectId, onSelect: () => pick(p.value) }));
  return (
    <PropRow icon={<FolderGlyph />} field="project">
      {mobile
        ? <ChoiceField label={L.agProject} field="project" value={form.projectId} options={projects} onChange={pick} style={{ flex: 1 }} />
        : <ActionMenu label={L.agProject} items={items} width={200} align="start" layer="modal"
          trigger={<MenuText aria-label={L.agProject} data-agenda-select="project" placeholder={!form.projectId}>{current?.label ?? form.projectId}</MenuText>} />}
    </PropRow>
  );
}

function NotesRow({ form, onChange, error }: Part & { error: string | null }) {
  const L = useVocab();
  const bare = useBareInput();
  return <>
    <PropRow icon={<NotesGlyph />} field="notes" top>
      <textarea value={form.notes} aria-label={L.agNotes} placeholder={L.agNotesPh} rows={3} aria-invalid={!!error || undefined}
        onChange={(event) => onChange({ ...form, notes: event.target.value })}
        style={{ ...bare, padding: '8px 0', resize: 'vertical', lineHeight: 1.5, minHeight: 64 }} />
    </PropRow>
    {error && <RowNote>{error}</RowNote>}
  </>;
}

export function AgendaEditorFields({ form, errors, showRequired, projects, settings, onChange, aside, footer }: AgendaEditorFieldsProps): JSX.Element {
  const L = useVocab();
  const errorText = useErrorText(errors, showRequired);
  const bare = useBareInput();
  return (
    <div data-agenda-editor-fields style={{ display: 'flex', flexDirection: 'column' }}>
      <KindSwitch form={form} settings={settings} onChange={onChange} aside={aside} />
      <TitleInput form={form} onChange={onChange} error={errorText('title')} />
      <AgendaTimeRows form={form} settings={settings} onChange={onChange}
        startError={errorText('start')} endError={errorText('end')} zoneError={errorText('timezone')} />
      {!form.undated && <AgendaRepeatFields repeat={form.repeat} startDate={form.startDate} errors={errors}
        onChange={(repeat) => onChange({ ...form, repeat })} />}
      {!form.undated && <AgendaReminderFields reminders={form.reminders} invalid={errors.includes('reminders')}
        onChange={(reminders) => onChange({ ...form, reminders })} />}
      <PropRow icon={<PlaceGlyph />} field="location">
        <input value={form.location} aria-label={L.agLocation} placeholder={L.agLocationPh} data-agenda-input="location"
          onChange={(event) => onChange({ ...form, location: event.target.value })} style={bare} />
      </PropRow>
      <ProjectRow form={form} onChange={onChange} projects={projects} />
      <NotesRow form={form} onChange={onChange} error={errorText('notes')} />
      {footer && <div style={{ paddingLeft: 26, marginTop: 6 }}>{footer}</div>}
    </div>
  );
}
