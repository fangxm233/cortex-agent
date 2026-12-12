import { useEffect, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useLang, useVocab, type Vocab } from '@/i18n';
import { dateLabel } from './agenda-vm';
import { MAX_TITLE } from './agenda-form-vm';
import { LATER_SHOWN, taskExcerpt, taskRelative, taskWhen, type TaskGroup, type TaskGroupKey, type TaskRow } from './agenda-task-vm';
import { FieldVariantContext } from './agenda-field-kit';
import { ChevronGlyph, CloseGlyph, DateGlyph, PlusSmallGlyph } from './AgendaGlyphs';
import { TaskRing } from './AgendaOccurrence';
import { DateToken } from './AgendaPickers';
import type { AgendaController } from './useAgendaController';

// The Tasks tab: a quick-add line on top (Enter files a task under the project filter, due on the
// date picked beside it, or undated), then the tasks grouped by when they are due — overdue, today,
// within a week, later, no date — and the done ones in a group that starts collapsed unless Show
// done is on. A row's ring marks it done; the rest of the row opens it.

const ONE_LINE: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

const GROUP_LABEL: Record<TaskGroupKey, keyof Vocab> = {
  overdue: 'agGroupOverdue', today: 'agGroupToday', week: 'agGroupWeek', later: 'agGroupLater', undated: 'agGroupUndated', done: 'agGroupDone',
};

interface ViewProps {
  agenda: AgendaController;
  touch: boolean;
}

function useQuickAdd(agenda: AgendaController) {
  const [text, setText] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const added = await agenda.tasks.add(text, date || undefined);
    setBusy(false);
    if (added) { setText(''); setDate(''); }
  };
  // Enter that confirms an IME composition is not a submit.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || busy) return;
    event.preventDefault();
    void submit();
  };
  return { text, setText, date, setDate, onKeyDown };
}

function QuickAdd({ agenda, touch }: ViewProps) {
  const L = useVocab();
  const { text, setText, date, setDate, onKeyDown } = useQuickAdd(agenda);
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8, minHeight: touch ? 44 : 34, padding: '0 8px 0 10px', boxSizing: 'border-box',
      border: '1px solid var(--proto-line)', borderRadius: 9, background: 'var(--proto-card)', color: 'var(--proto-faint)',
    }}>
      <PlusSmallGlyph />
      <input value={text} aria-label={L.agTaskAdd} placeholder={L.agTaskAddPh} maxLength={MAX_TITLE} data-agenda-task-add
        onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}
        style={{ flex: 1, minWidth: 0, border: 0, outline: 'none', background: 'transparent', font: 'inherit', fontSize: touch ? 16 : 13, color: 'var(--proto-ink)' }} />
      <DateToken value={date} onChange={setDate} label={L.agTaskDate} token="task-date"
        style={{ height: 24, gap: 5, fontSize: 12, color: date ? 'var(--proto-ink)' : 'var(--proto-muted)', background: 'transparent', border: '1px solid var(--proto-line)' }}>
        <DateGlyph size={12} />{date ? dateLabel(date, L) : L.agTaskDate}
      </DateToken>
      {date && <button type="button" aria-label={L.agNoDate} onClick={() => setDate('')} className={MENU_FOCUS}
        style={{ border: 0, padding: 2, background: 'transparent', color: 'var(--proto-faint)', cursor: 'pointer', display: 'grid' }}><CloseGlyph size={10} /></button>}
    </div>
  );
}

function DueText({ row, agenda }: { row: TaskRow; agenda: AgendaController }) {
  const L = useVocab();
  const lang = useLang();
  if (!row.due) return null;
  const relative = taskRelative(row, agenda.now, agenda.displayZone, L, lang);
  return <>{taskWhen(row.due, agenda.displayZone, L)}{relative && ` · ${relative}`}</>;
}

const SELECTED_BG = 'color-mix(in srgb, var(--proto-accent) 8%, transparent)';

/** The group already says overdue, so the title stays ink; the ring and the due turn red. */
function titleStyle(row: TaskRow): CSSProperties {
  const done = row.item.status === 'done';
  return { ...ONE_LINE, color: done ? 'var(--proto-faint)' : 'var(--proto-ink)', textDecoration: done ? 'line-through' : undefined };
}

function dueColor(row: TaskRow): string {
  return row.overdue ? 'var(--proto-danger)' : 'var(--proto-muted)';
}

/** The phone's two lines: the title, then the due (or the notes) and the project. */
function TouchText({ row, agenda, project }: { row: TaskRow; agenda: AgendaController; project?: string }) {
  const rest = [row.due ? '' : taskExcerpt(row.item.notes), project].filter(Boolean);
  return (
    <span style={{ flex: 1, minWidth: 0, lineHeight: 1.3 }}>
      <span style={{ ...titleStyle(row), display: 'block' }}>{row.item.title}</span>
      <small style={{ ...ONE_LINE, display: 'block', fontSize: 11.5, color: 'var(--proto-faint)' }}>
        {row.due && <span style={{ color: dueColor(row) }}><DueText row={row} agenda={agenda} /></span>}
        {row.due && rest.length > 0 && ' · '}
        {rest.join(' · ')}
      </small>
    </span>
  );
}

/** The desktop line: `title · notes | due · relative | project`. */
function DesktopText({ row, agenda, project }: { row: TaskRow; agenda: AgendaController; project?: string }) {
  const excerpt = taskExcerpt(row.item.notes);
  return <>
    <span style={{ ...titleStyle(row), flex: '0 0 auto', maxWidth: '70%' }}>{row.item.title}</span>
    {excerpt && <span style={{ ...ONE_LINE, flex: '0 1 auto', minWidth: 0, color: 'var(--proto-faint)' }}>· {excerpt}</span>}
    <span style={{ marginLeft: 'auto', flex: 'none', paddingLeft: 12, fontSize: 12, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', color: dueColor(row) }}>
      <DueText row={row} agenda={agenda} />
    </span>
    <span style={{ ...ONE_LINE, flex: 'none', width: 84, textAlign: 'right', fontSize: 12, color: 'var(--proto-faint)' }}>{project}</span>
  </>;
}

function TaskLine({ row, agenda, touch }: { row: TaskRow } & ViewProps) {
  const { item } = row;
  const project = agenda.projectFilter ? undefined : item.projectId;
  const selected = agenda.selectedTaskId === item.id;
  const shape: CSSProperties = touch
    ? { minHeight: 44, padding: '4px 6px', borderBottom: '1px solid var(--proto-line-2)' }
    : { height: 30, padding: '0 6px', borderRadius: 7 };
  return (
    <div role="button" tabIndex={0} data-agenda-task={item.id} aria-current={selected || undefined}
      className={`${MENU_FOCUS} ${selected ? '' : 'hover:bg-proto-line-2'}`}
      onClick={() => agenda.openTask(row)} onKeyDown={(event) => { if (event.key === 'Enter') agenda.openTask(row); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: touch ? 14 : 13, minWidth: 0, ...shape,
        background: selected ? SELECTED_BG : undefined,
      }}>
      <TaskRing task={{ status: item.status, overdue: row.overdue, projectId: item.projectId }} size={touch ? 15 : 13} hit={touch ? 40 : 22}
        onToggle={() => agenda.tasks.toggle(row)} />
      {touch ? <TouchText row={row} agenda={agenda} project={project} /> : <DesktopText row={row} agenda={agenda} project={project} />}
    </div>
  );
}

function GroupHead({ group, open, onToggle }: { group: TaskGroup; open?: boolean; onToggle?: () => void }) {
  const L = useVocab();
  const style: CSSProperties = {
    font: 'inherit', display: 'flex', alignItems: 'center', gap: 6, padding: '12px 2px 3px', fontSize: 12.5, fontWeight: 600, border: 0, background: 'transparent',
    color: group.key === 'overdue' ? 'var(--proto-danger)' : group.key === 'done' ? 'var(--proto-muted)' : 'var(--proto-ink-2)',
  };
  const content = <>
    {onToggle && <ChevronGlyph dir={open ? 'down' : 'right'} size={11} />}
    {L[GROUP_LABEL[group.key]]}
    <span style={{ fontWeight: 400, color: 'var(--proto-faint)' }}>{group.rows.length}</span>
  </>;
  if (!onToggle) return <div style={style}>{content}</div>;
  return <button type="button" aria-expanded={open} data-agenda-task-done-toggle onClick={onToggle} className={MENU_FOCUS} style={{ ...style, cursor: 'pointer' }}>{content}</button>;
}

function Group({ group, ...props }: { group: TaskGroup } & ViewProps) {
  const L = useVocab();
  const [all, setAll] = useState(false);
  const capped = group.key === 'later' && !all && group.rows.length > LATER_SHOWN + 1;
  const rows = capped ? group.rows.slice(0, LATER_SHOWN) : group.rows;
  return (
    <section data-agenda-task-group={group.key}>
      <GroupHead group={group} />
      {rows.map((row) => <TaskLine key={row.item.id} row={row} {...props} />)}
      {capped && <button type="button" onClick={() => setAll(true)} className={`${MENU_FOCUS} hover:text-proto-ink`}
        style={{ border: 0, background: 'transparent', padding: '4px 8px', fontSize: 12, color: 'var(--proto-muted)', cursor: 'pointer' }}>
        {fmt(L.agMore, { n: group.rows.length - LATER_SHOWN })}
      </button>}
    </section>
  );
}

function DoneGroup({ group, ...props }: { group: TaskGroup } & ViewProps) {
  const [open, setOpen] = useState(props.agenda.showDone);
  useEffect(() => setOpen(props.agenda.showDone), [props.agenda.showDone]);
  return (
    <section data-agenda-task-group="done">
      <GroupHead group={group} open={open} onToggle={() => setOpen(!open)} />
      {open && group.rows.map((row) => <TaskLine key={row.item.id} row={row} {...props} />)}
    </section>
  );
}

export function AgendaTaskView({ agenda, touch = false }: { agenda: AgendaController; touch?: boolean }): JSX.Element {
  const L = useVocab();
  const { groups, loaded } = agenda.tasks;
  const open = groups.filter((group) => group.key !== 'done');
  const done = groups.find((group) => group.key === 'done');
  return (
    <FieldVariantContext.Provider value={touch ? 'mobile' : 'desktop'}>
      <div data-agenda-tasks style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: touch ? '6px 10px calc(20px + env(safe-area-inset-bottom))' : '12px 18px 16px' }}>
        <div style={{ maxWidth: touch ? undefined : 820 }}>
          <QuickAdd agenda={agenda} touch={touch} />
          {open.map((group) => <Group key={group.key} group={group} agenda={agenda} touch={touch} />)}
          {loaded && !open.length && <div style={{ padding: '14px 4px', fontSize: 12.5, color: 'var(--proto-faint)' }}>{L.agTasksEmpty}</div>}
          {done && <DoneGroup group={done} agenda={agenda} touch={touch} />}
        </div>
      </div>
    </FieldVariantContext.Provider>
  );
}
