import { useState, type ReactNode } from 'react';
import { Button, IconButton, PlusGlyph, Popover, SegmentedControl } from '@/design';
import { useVocab } from '@/i18n';
import type { AgendaSettingsPatch } from './agenda-types';
import { monthTitle } from './agenda-vm';
import { ChoiceField, FieldVariantContext, type ChoiceOption } from './agenda-field-kit';
import { AgendaSettingsFields } from './AgendaSettingsFields';
import { ChevronGlyph, CloseGlyph, GearGlyph } from './AgendaGlyphs';
import type { AgendaController, AgendaView } from './useAgendaController';

// The modal's header: month navigation and title on the left (just the title in the Memos tab,
// which has no months); view, project filter, done toggle, settings menu, New and close on the right.

export interface AgendaToolbarProps {
  agenda: AgendaController;
  projectOptions: ChoiceOption<string>[];
  onSaveSettings: (patch: AgendaSettingsPatch) => void;
  /** Absent until the server can import calendar files. */
  onImport?: () => void;
  onExport: () => void;
  onClose: () => void;
}

function MenuAction({ onClick, children, action }: { onClick: () => void; children: ReactNode; action: string }) {
  return (
    <button type="button" data-agenda-menu={action} onClick={onClick} className="hover:bg-proto-line-2"
      style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', padding: '6px 8px', borderRadius: 6, fontSize: 13, color: 'var(--proto-ink)', cursor: 'pointer' }}>
      {children}
    </button>
  );
}

function SettingsMenu({ agenda, onSaveSettings, onImport, onExport }: Omit<AgendaToolbarProps, 'projectOptions' | 'onClose'>) {
  const L = useVocab();
  const [open, setOpen] = useState(false);
  const run = (fn: () => void) => () => { setOpen(false); fn(); };
  return (
    <Popover open={open} onOpenChange={setOpen} align="end" layer="modal"
      trigger={<IconButton label={L.agSettings} size={28} active={open} data-agenda-settings-trigger><GearGlyph /></IconButton>}>
      <div style={{ width: 300, display: 'flex', flexDirection: 'column', gap: 10, padding: 4 }}>
        <div style={{ fontSize: 13, fontWeight: 620, color: 'var(--proto-ink)' }}>{L.agSettings}</div>
        <FieldVariantContext.Provider value="desktop">
          <AgendaSettingsFields settings={agenda.settings} onSave={onSaveSettings} />
        </FieldVariantContext.Provider>
        <div style={{ borderTop: '1px solid var(--proto-line-2)', paddingTop: 6 }}>
          {onImport && <MenuAction action="import" onClick={run(onImport)}>{L.agImportIcs}</MenuAction>}
          <MenuAction action="export" onClick={run(onExport)}>{L.agExportIcs}</MenuAction>
        </div>
      </div>
    </Popover>
  );
}

const TITLE = { marginLeft: 8, fontSize: 16, fontWeight: 620, color: 'var(--proto-ink)', whiteSpace: 'nowrap' } as const;

function MonthNav({ agenda }: { agenda: AgendaController }) {
  const L = useVocab();
  if (agenda.view === 'memos') return <span data-agenda-title style={TITLE}>{L.agViewMemos}</span>;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
      <IconButton label={L.agPrevMonth} size={28} onClick={() => agenda.shift(-1)}><ChevronGlyph dir="left" /></IconButton>
      <IconButton label={L.agNextMonth} size={28} onClick={() => agenda.shift(1)}><ChevronGlyph dir="right" /></IconButton>
      <Button size="sm" onClick={agenda.goToday}>{L.agGoToday}</Button>
      <span data-agenda-title style={TITLE}>{monthTitle(agenda.cursor, L)}</span>
    </div>
  );
}

export function AgendaToolbar(props: AgendaToolbarProps): JSX.Element {
  const L = useVocab();
  const { agenda } = props;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 12px 10px 16px', flex: 'none', borderBottom: '1px solid var(--proto-line-2)' }}>
      <MonthNav agenda={agenda} />
      <div style={{ flex: 1 }} />
      <SegmentedControl<AgendaView> size="sm" ariaLabel={L.agTitle} value={agenda.view} onChange={agenda.setView} optionDataAttr="data-agenda-view"
        options={[{ value: 'month', label: L.agViewMonth }, { value: 'list', label: L.agViewList }, { value: 'memos', label: L.agViewMemos }]} />
      <FieldVariantContext.Provider value="desktop">
        <ChoiceField label={L.agProject} field="project-filter" value={agenda.projectFilter} options={props.projectOptions}
          onChange={agenda.setProjectFilter} style={{ width: 150, height: 28 }} />
      </FieldVariantContext.Provider>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--proto-muted)', whiteSpace: 'nowrap', cursor: 'pointer' }}>
        <input type="checkbox" checked={agenda.showDone} onChange={(event) => agenda.setShowDone(event.target.checked)}
          style={{ margin: 0, accentColor: 'var(--proto-accent)' }} />
        {L.agShowDone}
      </label>
      <SettingsMenu agenda={agenda} onSaveSettings={props.onSaveSettings} onImport={props.onImport} onExport={props.onExport} />
      <Button size="sm" variant="primary" data-agenda-new onClick={() => agenda.newOn()}><PlusGlyph size={11} />{L.agNew}</Button>
      <IconButton label={L.cmClose} size={28} onClick={props.onClose}><CloseGlyph /></IconButton>
    </div>
  );
}
