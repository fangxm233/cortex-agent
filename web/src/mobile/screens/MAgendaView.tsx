import type { ReactNode } from 'react';
import { useVocabOptional } from '@/i18n';
import { SegmentedControl, PlusGlyph } from '@/design';
import { MDrillHeader, MEmpty, MGroup, MGroupLabel, MScreen, MScrollBody, MC } from '@/mobile/ui/kit';
import type { AgendaOccurrenceInfo } from '@/features/agenda/agenda-types';
import { continuesOn, dateLabel, monthTitle, sectionLabel, type ListSection } from '@/features/agenda/agenda-vm';
import { AgendaMemoView } from '@/features/agenda/AgendaMemoView';
import { AgendaRow } from '@/features/agenda/AgendaOccurrence';
import { AgendaTimeline } from '@/features/agenda/AgendaTimeline';
import { ChevronGlyph } from '@/features/agenda/AgendaGlyphs';
import type { AgendaController, AgendaView } from '@/features/agenda/useAgendaController';
import { MAgendaMonth } from './MAgendaMonth';

// The phone agenda: the continuous list by default (the month bar stays put above its scroll and
// names the month at the top), the compact month with the picked day's items under it, or the
// memos. The header carries the view switch, the ⋯ menu and New; sheets come in through `overlay`.

export interface MAgendaViewProps {
  agenda: AgendaController;
  selectedDay: string | null;
  onPickDay: (date: string) => void;
  onBack: () => void;
  onMenu: () => void;
  menu: ReactNode;
  overlay: ReactNode;
}

const KEY = { border: 0, background: 'transparent', color: MC.ink, width: 40, height: 44, display: 'grid', placeItems: 'center', cursor: 'pointer', padding: 0 } as const;

function MonthBar({ agenda }: { agenda: AgendaController }) {
  const copy = useVocabOptional();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px 4px 14px' }}>
      <span data-agenda-title style={{ fontSize: 17, fontWeight: 650, color: MC.ink, flex: 1 }}>{monthTitle(agenda.cursor, copy)}</span>
      <button type="button" onClick={agenda.goToday} style={{ ...KEY, width: 'auto', padding: '0 10px', fontSize: 13, color: 'var(--proto-accent)' }}>{copy.agGoToday}</button>
      <button type="button" aria-label={copy.agPrevMonth} onClick={() => agenda.shift(-1)} style={KEY}><ChevronGlyph dir="left" size={16} /></button>
      <button type="button" aria-label={copy.agNextMonth} onClick={() => agenda.shift(1)} style={KEY}><ChevronGlyph dir="right" size={16} /></button>
    </div>
  );
}

/** `date`: the day these rows are listed under (a multi-day item reads all day after its first); none for overdue. */
function Rows({ agenda, rows, date }: { agenda: AgendaController; rows: AgendaOccurrenceInfo[]; date?: string }) {
  return (
    <MGroup>
      {rows.map((o) => <AgendaRow key={`${o.itemId}@${o.occurrence}`} o={o} touch withDate={!date}
        continued={!!date && continuesOn(o, date, agenda.displayZone)} displayZone={agenda.displayZone} now={agenda.now}
        projectLabel={o.projectId} onOpen={agenda.openOccurrence} onToggleDone={agenda.toggleDone} />)}
    </MGroup>
  );
}

function Sections({ agenda, sections }: { agenda: AgendaController; sections: ListSection[] }) {
  const copy = useVocabOptional();
  if (!sections.length) return <MEmpty>{copy.agEmpty}</MEmpty>;
  return <>{sections.map((section) => (
    <section key={section.key} data-agenda-section={section.key}>
      <MGroupLabel style={section.kind === 'overdue' ? { color: 'var(--proto-danger)' } : undefined}>{sectionLabel(section, copy)}</MGroupLabel>
      <Rows agenda={agenda} rows={section.rows} date={section.date} />
    </section>
  ))}</>;
}

const FILL = { height: '100%', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' } as const;

function ListBody({ agenda }: { agenda: AgendaController }) {
  const copy = useVocabOptional();
  const renderDay = (day: ListSection) => (
    <>
      <MGroupLabel style={{ paddingTop: 12, ...(day.kind === 'today' ? { color: 'var(--proto-accent)' } : null) }}>{sectionLabel(day, copy)}</MGroupLabel>
      {day.rows.length > 0 && <Rows agenda={agenda} rows={day.rows} date={day.key} />}
    </>
  );
  return (
    <div style={{ ...FILL, paddingTop: 4 }}>
      <MonthBar agenda={agenda} />
      <AgendaTimeline agenda={agenda} variant="mobile" renderDay={renderDay} />
    </div>
  );
}

function MonthBody({ agenda, selectedDay, onPickDay }: Pick<MAgendaViewProps, 'agenda' | 'selectedDay' | 'onPickDay'>) {
  const copy = useVocabOptional();
  const dayRows = selectedDay ? agenda.days.get(selectedDay) ?? [] : null;
  return (
    <>
      <MAgendaMonth grid={agenda.grid} days={agenda.days} weekStart={agenda.weekStart} selected={selectedDay} onPick={onPickDay} />
      {dayRows ? (
        <section>
          <MGroupLabel>{dateLabel(selectedDay!, copy)}</MGroupLabel>
          {dayRows.length ? <Rows agenda={agenda} rows={dayRows} date={selectedDay!} /> : <MEmpty>{copy.agEmpty}</MEmpty>}
        </section>
      ) : <Sections agenda={agenda} sections={agenda.sections} />}
    </>
  );
}

function Header({ agenda, onBack, onMenu, selectedDay }: Pick<MAgendaViewProps, 'agenda' | 'onBack' | 'onMenu' | 'selectedDay'>) {
  const copy = useVocabOptional();
  return (
    <MDrillHeader onBack={onBack} trailing={
      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <SegmentedControl<AgendaView> size="sm" ariaLabel={copy.agTitle} value={agenda.view} onChange={agenda.setView} optionDataAttr="data-agenda-view"
          options={[{ value: 'list', label: copy.agViewList }, { value: 'month', label: copy.agViewMonth }, { value: 'memos', label: copy.agViewMemos }]} />
        <button type="button" aria-label={copy.more} data-agenda-menu-trigger onClick={onMenu} style={{ ...KEY, color: MC.muted, fontSize: 18 }}>⋯</button>
        <button type="button" aria-label={copy.agNew} data-agenda-new onClick={() => agenda.newOn(agenda.view === 'month' ? selectedDay ?? undefined : undefined)} style={KEY}><PlusGlyph size={16} /></button>
      </div>
    }>
      <span style={{ fontSize: 17, fontWeight: 650, color: MC.ink }}>{copy.agTitle}</span>
    </MDrillHeader>
  );
}

function Body(props: MAgendaViewProps) {
  const { agenda } = props;
  if (agenda.view === 'memos') return <div style={FILL}><AgendaMemoView agenda={agenda} touch /></div>;
  if (agenda.view === 'list') return <ListBody agenda={agenda} />;
  return (
    <MScrollBody gap={12} padding="4px 0 0">
      <MonthBar agenda={agenda} />
      <MonthBody agenda={agenda} selectedDay={props.selectedDay} onPickDay={props.onPickDay} />
    </MScrollBody>
  );
}

export function MAgendaView(props: MAgendaViewProps): JSX.Element {
  const { agenda } = props;
  return (
    <MScreen label="agenda" header={<Header agenda={agenda} onBack={props.onBack} onMenu={props.onMenu} selectedDay={props.selectedDay} />}
      overlay={<>{props.menu}{props.overlay}</>}>
      <Body {...props} />
    </MScreen>
  );
}
