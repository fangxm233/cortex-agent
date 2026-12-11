import { useRef, type CSSProperties, type ReactNode } from 'react';
import { Button, IconButton, SegmentedControl } from '@/design';
import { fmt, useVocab, type Vocab } from '@/i18n';
import type { AgendaConflict, AgendaImportResult, AgendaKind } from './agenda-types';
import { MemoMark, MilestoneDiamond } from './AgendaOccurrence';
import { IMPORT_KEEP_PROJECT, IMPORT_NO_PROJECT, importError, importSummary, type ImportError, type ImportForm, type ImportSource } from './agenda-import-vm';
import { CheckField, ChoiceField, Field, FieldVariantContext, TextField, type ChoiceOption, type FieldVariant } from './agenda-field-kit';
import { CloseGlyph, FlagGlyph, RepeatGlyph } from './AgendaGlyphs';
import { useAgendaImport } from './useAgendaImport';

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

const PREVIEW_CAP = 20;

const ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, padding: '3px 0' };

const KIND_LABEL: Record<AgendaKind, keyof Vocab> = { event: 'agKindEvent', deadline: 'agKindDeadline', milestone: 'agKindMilestone', memo: 'agKindMemo' };

const KIND_MARK: Record<AgendaKind, () => JSX.Element> = {
  event: () => <span style={{ width: 6, height: 6, borderRadius: 3, background: 'currentColor' }} />,
  deadline: () => <FlagGlyph size={10} />,
  milestone: () => <MilestoneDiamond />,
  memo: () => <MemoMark />,
};

/** The entry's kind as the agenda marks it (dot, flag, ◆, a memo's box), named for hover and screen readers. */
function ImportKind({ kind }: { kind: AgendaKind }) {
  const L = useVocab();
  const label = L[KIND_LABEL[kind]];
  const mark = KIND_MARK[kind]();
  return (
    <span role="img" aria-label={label} title={label} data-agenda-import-kind={kind}
      style={{ width: 12, flex: 'none', display: 'grid', placeItems: 'center', color: 'var(--proto-accent)' }}>{mark}</span>
  );
}

function Preview({ result }: { result: AgendaImportResult }) {
  const L = useVocab();
  // The server lists at most PREVIEW_CAP rows and leaves out entries it filters away (past ones), so
  // only a full preview has more behind it.
  const rest = result.preview.length >= PREVIEW_CAP ? result.total - result.preview.length : 0;
  return (
    <div data-agenda-import-preview style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12.5, color: 'var(--proto-ink)' }}>{importSummary(result, L)}</div>
      <div style={{ fontSize: 12, color: 'var(--proto-muted)' }}>{fmt(L.agImportActions, { created: result.created, updated: result.updated, skipped: result.skipped })}</div>
      <div>
        {result.preview.map((row, i) => (
          <div key={i} style={ROW}>
            <span style={{ width: 40, flex: 'none', color: ACTION_TONE[row.action] }}>{L[ACTION_KEY[row.action]]}</span>
            <ImportKind kind={row.kind} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--proto-ink-2)' }}>{row.title}</span>
            {row.repeating && <span style={{ color: 'var(--proto-faint)' }}><RepeatGlyph /></span>}
            <span style={{ flex: 'none', color: 'var(--proto-muted)', fontVariantNumeric: 'tabular-nums' }}>{row.start?.replace('T', ' ') ?? ''}</span>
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

function useImportState(props: AgendaImportPanelProps) {
  const L = useVocab();
  const error = importError(props.form);
  return {
    error,
    message: error && error !== 'source' ? L[ERROR_KEY[error]] : null,
    canImport: !!props.preview && !error && props.preview.created + props.preview.updated > 0,
  };
}

function Body({ props, message, previewButton }: { props: AgendaImportPanelProps; message: string | null; previewButton?: ReactNode }) {
  return (
    <>
      <SourceFields form={props.form} onChange={props.onChange} onFile={props.onFile} />
      {message && <div role="alert" style={{ fontSize: 11.5, color: 'var(--proto-danger)' }}>{message}</div>}
      <Options form={props.form} projects={props.projects} onChange={props.onChange} />
      {previewButton}
      {props.preview && <Preview result={props.preview} />}
    </>
  );
}

function DesktopLayout(props: AgendaImportPanelProps) {
  const L = useVocab();
  const { error, message, canImport } = useImportState(props);
  return (
    <div data-agenda-import style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', padding: '12px 10px 8px 16px', flex: 'none' }}>
        <span style={{ fontSize: 14, fontWeight: 620, color: 'var(--proto-ink)' }}>{L.agImportIcs}</span>
        <IconButton label={L.cmClose} size={26} onClick={props.onClose} style={{ marginLeft: 'auto' }}><CloseGlyph size={12} /></IconButton>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 16px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Body props={props} message={message} />
      </div>
      <div style={{ flex: 'none', display: 'flex', gap: 8, padding: '10px 16px 14px', borderTop: '1px solid var(--proto-line-2)' }}>
        <Button variant="secondary" data-agenda-import-preview-button disabled={!!error || props.pending} onClick={props.onPreview} style={{ marginLeft: 'auto' }}>{L.agPreview}</Button>
        <Button variant="primary" data-agenda-import-confirm disabled={!canImport || props.pending} onClick={props.onConfirm}>{L.agImportConfirm}</Button>
      </div>
    </div>
  );
}

/** Phone sheet: Cancel · title · Import on top, like the item editor; Preview sits under the options. */
function MobileLayout(props: AgendaImportPanelProps) {
  const L = useVocab();
  const { error, message, canImport } = useImportState(props);
  const previewButton = (
    <Button variant="secondary" data-agenda-import-preview-button disabled={!!error || props.pending} onClick={props.onPreview}>{L.agPreview}</Button>
  );
  return (
    <div data-agenda-import style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button variant="ghost" onClick={props.onClose}>{L.cancel}</Button>
        <span style={{ flex: 1, textAlign: 'center', fontSize: 15, fontWeight: 620, color: 'var(--proto-ink)' }}>{L.agImportIcs}</span>
        <Button variant="primary" data-agenda-import-confirm disabled={!canImport || props.pending} onClick={props.onConfirm}>{L.agImportConfirm}</Button>
      </div>
      <Body props={props} message={message} previewButton={previewButton} />
    </div>
  );
}

export function AgendaImportPanel(props: AgendaImportPanelProps): JSX.Element {
  return (
    <FieldVariantContext.Provider value={props.variant}>
      {props.variant === 'desktop' ? <DesktopLayout {...props} /> : <MobileLayout {...props} />}
    </FieldVariantContext.Provider>
  );
}

/** The panel with its own import state; mounting it starts a fresh form. */
export function AgendaImportSurface({ projects, variant, onError, onClose }: {
  projects: ChoiceOption<string>[];
  variant: FieldVariant;
  onError: (title: string, error: unknown) => void;
  onClose: () => void;
}): JSX.Element {
  const ics = useAgendaImport({ onError, onDone: onClose });
  return (
    <AgendaImportPanel form={ics.form} preview={ics.preview} pending={ics.pending} projects={projects} variant={variant}
      onChange={ics.change} onFile={ics.file} onPreview={ics.runPreview} onConfirm={ics.confirm} onClose={onClose} />
  );
}
