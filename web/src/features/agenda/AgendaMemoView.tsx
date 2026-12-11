import { useEffect, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { FieldCell } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt } from '@/i18n/fmt';
import { useVocab } from '@/i18n';
import type { AgendaItemInfo } from './agenda-types';
import { memoExcerpt, type MemoGroup } from './agenda-memo-vm';
import { MAX_TITLE } from './agenda-form-vm';
import { FieldVariantContext, useCellStyle, useInputStyle } from './agenda-field-kit';
import { ChevronGlyph } from './AgendaGlyphs';
import { DoneBox } from './AgendaOccurrence';
import type { AgendaController } from './useAgendaController';

// The Memos tab: a quick-add line pinned on top (Enter files a memo under the project filter), then
// open memos grouped by project, and the done ones in a "Done (N)" group that starts collapsed
// unless Show done is on. A row's box marks it done; the rest of the row opens it in the editor.

export interface AgendaMemoRowProps {
  memo: AgendaItemInfo;
  selected?: boolean;
  /** Phone density: taller rows, a 44px box. */
  touch?: boolean;
  /** The project, where rows of several projects share a group (Done). */
  projectLabel?: string;
  onOpen: (memo: AgendaItemInfo) => void;
  onToggle: (memo: AgendaItemInfo) => void;
}

const ONE_LINE: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

export function AgendaMemoRow({ memo, selected, touch = false, projectLabel, onOpen, onToggle }: AgendaMemoRowProps): JSX.Element {
  const L = useVocab();
  const done = memo.status === 'done';
  const excerpt = memoExcerpt(memo.notes);
  return (
    <div role="button" tabIndex={0} className={`agenda-row ${MENU_FOCUS}`} data-agenda-memo={memo.id} aria-current={selected || undefined}
      onClick={() => onOpen(memo)} onKeyDown={(event) => { if (event.key === 'Enter') onOpen(memo); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, minHeight: touch ? 52 : 38, padding: touch ? '8px 14px' : '5px 10px',
        borderRadius: touch ? 0 : 8, cursor: 'pointer', background: selected ? 'var(--proto-line-2)' : undefined,
      }}>
      <DoneBox done={done} label={done ? L.agMarkOpen : L.agMarkDone} touch={touch} edge="start" onToggle={() => onToggle(memo)} />
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span style={{ ...ONE_LINE, fontSize: touch ? 14.5 : 13, color: done ? 'var(--proto-muted)' : 'var(--proto-ink)', textDecoration: done ? 'line-through' : undefined }}>
          {memo.title}
        </span>
        {excerpt && <span style={{ ...ONE_LINE, fontSize: 11.5, color: 'var(--proto-muted)' }}>{excerpt}</span>}
      </span>
      {projectLabel && <span data-agenda-project style={{ flex: 'none', fontSize: 11.5, padding: '0 6px', borderRadius: 'var(--r-chip)', background: 'var(--proto-line-2)', color: 'var(--proto-ink-2)' }}>{projectLabel}</span>}
    </div>
  );
}

function QuickAddInput({ onAdd }: { onAdd: (text: string) => Promise<boolean> }) {
  const L = useVocab();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const added = await onAdd(text);
    setBusy(false);
    if (added) setText('');
  };
  // Enter that confirms an IME composition is not a submit.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || busy) return;
    event.preventDefault();
    void submit();
  };
  return (
    <FieldCell style={useCellStyle()}>
      <input value={text} aria-label={L.agMemoAdd} placeholder={L.agMemoAddPh} maxLength={MAX_TITLE} data-agenda-memo-add
        onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} style={useInputStyle()} />
    </FieldCell>
  );
}

function QuickAdd({ onAdd, touch }: { onAdd: (text: string) => Promise<boolean>; touch: boolean }) {
  return (
    <FieldVariantContext.Provider value={touch ? 'mobile' : 'desktop'}>
      <QuickAddInput onAdd={onAdd} />
    </FieldVariantContext.Provider>
  );
}

interface ListProps {
  agenda: AgendaController;
  touch: boolean;
}

const HEAD: Record<'desktop' | 'touch', CSSProperties> = {
  desktop: { padding: '12px 10px 4px', fontSize: 12, fontWeight: 600, color: 'var(--proto-muted)' },
  touch: { padding: '14px 14px 6px', fontSize: 12, fontWeight: 600, color: 'var(--proto-muted)' },
};

function Rows({ agenda, touch, memos, withProject }: ListProps & { memos: AgendaItemInfo[]; withProject?: boolean }) {
  return <>{memos.map((memo, i) => (
    <div key={memo.id}>
      {touch && i > 0 && <div aria-hidden="true" style={{ height: 1, marginLeft: 54, background: 'var(--proto-line)' }} />}
      <AgendaMemoRow memo={memo} touch={touch} selected={agenda.selectedMemoId === memo.id}
        projectLabel={withProject && !agenda.projectFilter ? memo.projectId : undefined} onOpen={agenda.openMemo} onToggle={agenda.memos.toggle} />
    </div>
  ))}</>;
}

function Group({ group, ...props }: ListProps & { group: MemoGroup }) {
  const L = useVocab();
  return (
    <section data-agenda-memo-group={group.key}>
      {!props.agenda.projectFilter && <div style={HEAD[props.touch ? 'touch' : 'desktop']}>{group.projectId ?? L.agNoProject}</div>}
      <Rows {...props} memos={group.memos} />
    </section>
  );
}

function DoneGroup(props: ListProps) {
  const L = useVocab();
  const { done } = props.agenda.memos.sections;
  const [open, setOpen] = useState(props.agenda.showDone);
  useEffect(() => setOpen(props.agenda.showDone), [props.agenda.showDone]);
  if (!done.length) return null;
  return (
    <section data-agenda-memo-group="done">
      <button type="button" aria-expanded={open} data-agenda-memo-done-toggle onClick={() => setOpen(!open)}
        style={{ ...HEAD[props.touch ? 'touch' : 'desktop'], display: 'flex', alignItems: 'center', gap: 4, border: 0, background: 'transparent', cursor: 'pointer' }}>
        <ChevronGlyph dir={open ? 'down' : 'right'} size={11} />
        {fmt(L.agMemoDoneGroup, { n: done.length })}
      </button>
      {open && <Rows {...props} memos={done} withProject />}
    </section>
  );
}

export function AgendaMemoView({ agenda, touch = false }: { agenda: AgendaController; touch?: boolean }): JSX.Element {
  const L = useVocab();
  const { sections, loaded } = agenda.memos;
  return (
    <div data-agenda-memos style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 'none', padding: touch ? '6px 14px 4px' : '10px 6px 4px' }}>
        <QuickAdd onAdd={agenda.memos.add} touch={touch} />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: touch ? 'calc(20px + env(safe-area-inset-bottom))' : 12 }}>
        {sections.groups.map((group) => <Group key={group.key} group={group} agenda={agenda} touch={touch} />)}
        {loaded && !sections.groups.length && <div style={{ padding: touch ? '14px' : '12px 10px', fontSize: 12, color: 'var(--proto-faint)' }}>{L.agMemosEmpty}</div>}
        <DoneGroup agenda={agenda} touch={touch} />
      </div>
    </div>
  );
}
