import { useRef, type CSSProperties } from 'react';
import { Button, IconButton, SegmentedControl } from '@/design';
import { fmt, useVocab, type Vocab } from '@/i18n';
import type { AgendaConflict, AgendaImportResult } from './agenda-types';
import { IMPORT_KEEP_PROJECT, IMPORT_NO_PROJECT, importError, type ImportError, type ImportForm, type ImportSource } from './agenda-import-vm';
import { CheckField, ChoiceField, Field, FieldVariantContext, TextField, type ChoiceOption, type FieldVariant } from './agenda-field-kit';
import { CloseGlyph, FlagGlyph, RepeatGlyph } from './AgendaGlyphs';

// ICS import: a file (read here, in the browser) or a link (fetched by the server), the options,
// then a dry-run preview of what would be created, updated or skipped before anything is written.

export interface AgendaImportPanelProps {
  form: ImportForm;
  preview: AgendaImportResult | null;
  pending: boolean;
  projects: ChoiceOption<string>[];
  variant: FieldVariant;
  onChange: (form: ImportForm) => void;
  onFile: (file: File) => void;
  onPreview: () => void;
  onConfirm: () => void;
  onClose: () => void;
}

const ERROR_KEY: Record<ImportError, keyof Vocab> = { source: 'agErrImportSource', url: 'agErrImportUrl', tooLarge: 'agErrImportTooLarge' };
const ACTION_KEY = { create: 'agActionCreate', update: 'agActionUpdate', skip: 'agActionSkip' } as const;
const ACTION_TONE = { create: 'var(--proto-success)', update: 'var(--proto-accent)', skip: 'var(--proto-faint)' } as const;

function FilePicker({ form, onFile }: Pick<AgendaImportPanelProps, 'form' | 'onFile'>) {
  const L = useVocab();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <input ref={input} type="file" accept=".ics,text/calendar" hidden data-agenda-import-file
        onChange={(event) => { const file = event.target.files?.[0]; if (file) onFile(file); event.target.value = ''; }} />
      <Button size="sm" onClick={() => input.current?.click()}>{form.fileName ? L.agChangeFile : L.agChooseFile}</Button>
      {form.fileName && <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5, color: 'var(--proto-ink-2)' }}>{form.fileName}</span>}
    </div>
  );
}

function Options({ form, projects, onChange }: Pick<AgendaImportPanelProps, 'form' | 'projects' | 'onChange'>) {
  const L = useVocab();
  const targets = [{ value: IMPORT_KEEP_PROJECT, label: L.agImportKeep }, { value: IMPORT_NO_PROJECT, label: L.agNoProject },
    ...projects.filter((p) => p.value)];
  return (
    <>
      <Field label={L.agProject}>
        <ChoiceField label={L.agProject} field="import-target" value={form.target} options={targets} onChange={(target) => onChange({ ...form, target })} />
      </Field>
      <Field label={L.agOnConflict}>
        <SegmentedControl<AgendaConflict> ariaLabel={L.agOnConflict} fill size="sm" value={form.onConflict} optionDataAttr="data-agenda-conflict"
          options={[{ value: 'update', label: L.agConflictUpdate }, { value: 'skip', label: L.agConflictSkip }]}
          onChange={(onConflict) => onChange({ ...form, onConflict })} />
      </Field>
      <CheckField field="only-future" label={L.agOnlyFuture} checked={form.onlyFuture} onChange={(onlyFuture) => onChange({ ...form, onlyFuture })} />
      <CheckField field="default-reminders" label={L.agUseDefaultReminders} checked={form.useDefaultReminders}
        onChange={(useDefaultReminders) => onChange({ ...form, useDefaultReminders })} />
    </>
  );
}

const ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, padding: '3px 0' };

function Preview({ result }: { result: AgendaImportResult }) {
  const L = useVocab();
  const rest = result.total - result.preview.length;
  return (
    <div data-agenda-import-preview style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12.5, color: 'var(--proto-ink)' }}>{fmt(L.agImportSummary, { total: result.total, events: result.events, deadlines: result.deadlines, repeating: result.repeating })}</div>
      <div style={{ fontSize: 12, color: 'var(--proto-muted)' }}>{fmt(L.agImportActions, { created: result.created, updated: result.updated, skipped: result.skipped })}</div>
      <div>
        {result.preview.map((row, i) => (
          <div key={i} style={ROW}>
            <span style={{ width: 40, flex: 'none', color: ACTION_TONE[row.action] }}>{L[ACTION_KEY[row.action]]}</span>
            {row.kind === 'deadline' && <span style={{ color: 'var(--proto-accent)' }}><FlagGlyph size={10} /></span>}
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--proto-ink-2)' }}>{row.title}</span>
            {row.repeating && <span style={{ color: 'var(--proto-faint)' }}><RepeatGlyph /></span>}
            <span style={{ flex: 'none', color: 'var(--proto-muted)', fontVariantNumeric: 'tabular-nums' }}>{row.start.replace('T', ' ')}</span>
          </div>
        ))}
        {rest > 0 && <div style={{ ...ROW, color: 'var(--proto-muted)' }}>{fmt(L.agImportMore, { n: rest })}</div>}
      </div>
      {result.warnings.length > 0 && <Field label={L.agImportWarnings}>
        <ul data-agenda-import-warnings style={{ margin: 0, paddingLeft: 16, fontSize: 12, color: 'var(--proto-amber-fg)', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {result.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
        </ul>
      </Field>}
    </div>
  );
}

function SourceFields({ form, onChange, onFile }: Pick<AgendaImportPanelProps, 'form' | 'onChange' | 'onFile'>) {
  const L = useVocab();
  return (
    <>
      <SegmentedControl<ImportSource> ariaLabel={L.agImportIcs} fill size="sm" value={form.source} optionDataAttr="data-agenda-import-source"
        options={[{ value: 'file', label: L.agImportFromFile }, { value: 'url', label: L.agImportFromUrl }]}
        onChange={(source) => onChange({ ...form, source })} />
      {form.source === 'file' ? <FilePicker form={form} onFile={onFile} />
        : <TextField field="import-url" label={L.agImportFromUrl} placeholder={L.agUrlPh} value={form.url} onChange={(url) => onChange({ ...form, url })} />}
    </>
  );
}

export function AgendaImportPanel(props: AgendaImportPanelProps): JSX.Element {
  const L = useVocab();
  const { form, preview, pending, variant } = props;
  const error = importError(form);
  const showError = error && error !== 'source' ? L[ERROR_KEY[error]] : null;
  const canImport = !!preview && !error && preview.created + preview.updated > 0;
  return (
    <FieldVariantContext.Provider value={variant}>
      <div data-agenda-import style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
        {variant === 'desktop' && <div style={{ display: 'flex', alignItems: 'center', padding: '12px 10px 8px 16px', flex: 'none' }}>
          <span style={{ fontSize: 14, fontWeight: 620, color: 'var(--proto-ink)' }}>{L.agImportIcs}</span>
          <IconButton label={L.cmClose} size={26} onClick={props.onClose} style={{ marginLeft: 'auto' }}><CloseGlyph size={12} /></IconButton>
        </div>}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 16px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <SourceFields form={form} onChange={props.onChange} onFile={props.onFile} />
          {showError && <div role="alert" style={{ fontSize: 11.5, color: 'var(--proto-danger)' }}>{showError}</div>}
          <Options form={form} projects={props.projects} onChange={props.onChange} />
          {preview && <Preview result={preview} />}
        </div>
        <div style={{ flex: 'none', display: 'flex', gap: 8, padding: '10px 16px 14px', borderTop: '1px solid var(--proto-line-2)' }}>
          <Button variant="secondary" data-agenda-import-preview-button disabled={!!error || pending} onClick={props.onPreview} style={{ marginLeft: 'auto' }}>{L.agPreview}</Button>
          <Button variant="primary" data-agenda-import-confirm disabled={!canImport || pending} onClick={props.onConfirm}>{L.agImportConfirm}</Button>
        </div>
      </div>
    </FieldVariantContext.Provider>
  );
}
