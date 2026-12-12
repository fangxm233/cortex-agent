import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { ActionMenu, Button, IconButton, PlusGlyph, SegmentedControl, type ActionMenuItem } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useVocab, type Vocab } from '@/i18n';
import { monthTitle } from './agenda-vm';
import type { ChoiceOption } from './agenda-field-kit';
import { ChevronGlyph, CloseGlyph, MoreGlyph } from './AgendaGlyphs';
import type { AgendaController, AgendaView } from './useAgendaController';

// The sheet's header, one row: ‹ › Today and the month on the left (just "Tasks" in the Tasks tab,
// which has no months); the view switch, the project filter, the ⋯ menu (show done, ICS import
// and export, settings), New and close on the right.

export interface AgendaToolbarProps {
  agenda: AgendaController;
  projectOptions: ChoiceOption<string>[];
  /** Absent until the server can import calendar files. */
  onImport?: () => void;
  onExport: () => void;
  onSettings: () => void;
  onClose: () => void;
}

const TITLE = { marginLeft: 8, fontSize: 16, fontWeight: 650, color: 'var(--proto-ink)', whiteSpace: 'nowrap' } as const;

function MonthNav({ agenda }: { agenda: AgendaController }) {
  const L = useVocab();
  if (agenda.view === 'tasks') return <span data-agenda-title style={{ ...TITLE, marginLeft: 2 }}>{L.agViewTasks}</span>;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
      <IconButton label={L.agPrevMonth} size={28} onClick={() => agenda.shift(-1)}><ChevronGlyph dir="left" /></IconButton>
      <IconButton label={L.agNextMonth} size={28} onClick={() => agenda.shift(1)}><ChevronGlyph dir="right" /></IconButton>
      <Button size="sm" onClick={agenda.goToday} style={{ marginLeft: 4 }}>{L.agGoToday}</Button>
      <span data-agenda-title style={TITLE}>{monthTitle(agenda.cursor, L)}</span>
    </div>
  );
}

/** A quiet text trigger with a caret: the project filter's face. */
const FilterTrigger = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(function FilterTrigger({ children, style, ...rest }, ref) {
  return (
    <button ref={ref} type="button" {...rest} className={`${MENU_FOCUS} hover:bg-proto-line-2`} style={{
      display: 'inline-flex', alignItems: 'center', gap: 4, height: 28, padding: '0 8px', border: 0, borderRadius: 7, background: 'transparent',
      font: 'inherit', fontSize: 13, color: 'var(--proto-ink)', cursor: 'pointer', maxWidth: 170, whiteSpace: 'nowrap', ...style,
    }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{children}</span>
      <span aria-hidden="true" style={{ color: 'var(--proto-faint)', display: 'grid' }}><ChevronGlyph dir="down" size={10} /></span>
    </button>
  );
});

function ProjectFilter({ agenda, options }: { agenda: AgendaController; options: ChoiceOption<string>[] }): JSX.Element {
  const L = useVocab();
  const current = options.find((o) => o.value === agenda.projectFilter) ?? options[0];
  const items: ActionMenuItem[] = options.map((o) => ({
    key: o.value || 'all', label: o.label, checked: o.value === agenda.projectFilter, onSelect: () => agenda.setProjectFilter(o.value),
  }));
  return (
    <ActionMenu label={L.agProject} items={items} width={190} layer="modal"
      trigger={<FilterTrigger aria-label={L.agProject} data-agenda-project-filter>{current?.label}</FilterTrigger>} />
  );
}

/** The ⋯ menu's rows. */
function agendaMenuItems(L: Vocab, agenda: AgendaController, actions: Pick<AgendaToolbarProps, 'onImport' | 'onExport' | 'onSettings'>): ActionMenuItem[] {
  const items: ActionMenuItem[] = [
    { key: 'show-done', label: L.agShowDone, checked: agenda.showDone, keepOpen: true, onSelect: () => agenda.setShowDone(!agenda.showDone) },
  ];
  if (actions.onImport) items.push({ key: 'import', label: L.agImportIcs, onSelect: actions.onImport, separated: true });
  items.push({ key: 'export', label: L.agExportIcs, onSelect: actions.onExport, separated: !actions.onImport });
  items.push({ key: 'settings', label: L.agOpenSettings, onSelect: actions.onSettings, separated: true });
  return items;
}

export function AgendaToolbar(props: AgendaToolbarProps): JSX.Element {
  const L = useVocab();
  const { agenda } = props;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '10px 12px 10px 14px', flex: 'none', borderBottom: '1px solid var(--proto-line-2)' }}>
      <MonthNav agenda={agenda} />
      <div style={{ flex: 1 }} />
      <SegmentedControl<AgendaView> size="sm" ariaLabel={L.agTitle} value={agenda.view} onChange={agenda.setView} optionDataAttr="data-agenda-view"
        options={[{ value: 'month', label: L.agViewMonth }, { value: 'list', label: L.agViewList }, { value: 'tasks', label: L.agViewTasks }]} />
      <ProjectFilter agenda={agenda} options={props.projectOptions} />
      <ActionMenu label={L.agMoreActions} items={agendaMenuItems(L, agenda, props)} layer="modal"
        trigger={<IconButton label={L.agMoreActions} size={28} data-agenda-menu-trigger><MoreGlyph /></IconButton>} />
      <Button size="sm" variant="primary" data-agenda-new onClick={() => agenda.newOn()} style={{ marginLeft: 2 }}><PlusGlyph size={11} />{L.agNew}</Button>
      <IconButton label={L.cmClose} size={28} onClick={props.onClose}><CloseGlyph /></IconButton>
    </div>
  );
}
