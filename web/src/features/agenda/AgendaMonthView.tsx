import { useState, type CSSProperties } from 'react';
import { Popover } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { projectColor } from './agenda-color';
import { monthCells, type BarSegment, type MonthCell } from './agenda-month-vm';
import { continuesOn, dateLabel, occurrenceKey, weekdayHeaders, type GridDay, type WeekStart } from './agenda-vm';
import { AgendaChip } from './AgendaOccurrence';

// The month grid: seven columns, whole weeks, rows sharing the height. All-day and multi-day events
// are tinted bars that join across days; timed events and tasks are one-line chips under them. A
// full cell ends in "N more", which opens the day in a popover; clicking a cell's empty space
// starts a new item on that date.

export interface AgendaMonthViewProps {
  grid: GridDay[];
  days: Map<string, AgendaOccurrenceInfo[]>;
  weekStart: WeekStart;
  displayZone: string;
  selectedKey?: string | null;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  onNew: (date: string) => void;
  /** A task's ring flips done (here and in the "N more" popover). */
  onToggleDone: (o: AgendaOccurrenceInfo) => void;
}

type CellHandlers = Pick<AgendaMonthViewProps, 'displayZone' | 'selectedKey' | 'onOpen' | 'onToggleDone'>;

const LINE = 19;
/** How far a joined bar reaches into the neighbouring cell's padding and border. */
const JOIN = 4;

function barShape(seg: BarSegment): CSSProperties {
  const left = seg.starts ? 5 : 0;
  const right = seg.ends ? 5 : 0;
  return {
    borderRadius: `${left}px ${right}px ${right}px ${left}px`,
    marginLeft: seg.starts ? 0 : -JOIN, marginRight: seg.ends ? 0 : -JOIN,
  };
}

function Bar({ seg, selected, onOpen }: { seg: BarSegment; selected: boolean; onOpen: (o: AgendaOccurrenceInfo) => void }) {
  const color = projectColor(seg.o.projectId);
  return (
    <div role="button" tabIndex={seg.titled ? 0 : -1} aria-label={seg.titled ? undefined : seg.o.title} data-agenda-bar={occurrenceKey(seg.o)}
      className={MENU_FOCUS} onClick={(event) => { event.stopPropagation(); onOpen(seg.o); }}
      onKeyDown={(event) => { if (event.key === 'Enter') { event.stopPropagation(); onOpen(seg.o); } }}
      style={{
        height: LINE - 1, margin: '0 0 1px', padding: '0 6px', fontSize: 12, lineHeight: `${LINE - 1}px`, fontWeight: 600,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer', position: 'relative', zIndex: 1,
        background: color.tint, color: color.ink, outline: selected ? '1.5px solid var(--proto-accent)' : undefined, ...barShape(seg),
      }}>
      {seg.titled ? seg.o.title : ' '}
    </div>
  );
}

function MoreButton({ cell, handlers }: { cell: MonthCell; handlers: CellHandlers }) {
  const L = useVocab();
  const [open, setOpen] = useState(false);
  const trigger = (
    <button type="button" className={`${MENU_FOCUS} hover:text-proto-ink`} data-agenda-more={cell.day.date} onClick={(event) => event.stopPropagation()}
      style={{ border: 0, background: 'transparent', padding: '0 4px', height: LINE - 2, fontSize: 11.5, color: 'var(--proto-muted)', cursor: 'pointer', textAlign: 'left' }}>
      {fmt(L.agMore, { n: cell.hidden })}
    </button>
  );
  return (
    <Popover trigger={trigger} open={open} onOpenChange={setOpen} align="start" layer="modal">
      <div data-agenda-day-popover={cell.day.date} style={{ width: 230, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--proto-ink)', padding: '0 4px 4px' }}>{dateLabel(cell.day.date, L)}</div>
        {cell.all.map((o) => <AgendaChip key={occurrenceKey(o)} o={o} displayZone={handlers.displayZone}
          continued={o.allDay || continuesOn(o, cell.day.date, handlers.displayZone)} onToggleDone={handlers.onToggleDone}
          onOpen={(picked) => { setOpen(false); handlers.onOpen(picked); }} />)}
      </div>
    </Popover>
  );
}

function DayNumber({ day }: { day: GridDay }) {
  return (
    <div style={{ height: 20, display: 'flex', alignItems: 'center', padding: '0 4px', flex: 'none' }}>
      <span style={{
        minWidth: 12, padding: day.today ? '1px 6px' : 0, borderRadius: 10, fontSize: 12, fontVariantNumeric: 'tabular-nums',
        fontWeight: day.today ? 650 : 400, lineHeight: '16px', textAlign: 'center',
        color: day.today ? 'var(--ink-solid-fg)' : day.inMonth ? 'var(--proto-ink-2)' : 'var(--proto-faint)',
        background: day.today ? 'var(--proto-accent)' : 'transparent',
      }}>{day.day}</span>
    </div>
  );
}

function DayCell({ cell, column, onNew, handlers }: { cell: MonthCell; column: number; onNew: (date: string) => void; handlers: CellHandlers }) {
  const { day } = cell;
  const weekend = day.weekday === 0 || day.weekday === 6;
  return (
    <div role="gridcell" data-agenda-day={day.date} data-today={day.today || undefined} onClick={() => onNew(day.date)}
      style={{
        minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', padding: '4px 3px 2px', cursor: 'default',
        borderTop: '1px solid var(--proto-line)', borderLeft: column ? '1px solid var(--proto-line-2)' : undefined,
        background: weekend ? 'color-mix(in srgb, var(--proto-line-2) 40%, transparent)' : undefined,
      }}>
      <DayNumber day={day} />
      {cell.lanes.map((seg, i) => (seg
        ? <Bar key={occurrenceKey(seg.o)} seg={seg} selected={handlers.selectedKey === occurrenceKey(seg.o)} onOpen={handlers.onOpen} />
        : <div key={`gap-${i}`} aria-hidden="true" style={{ height: LINE, flex: 'none' }} />))}
      {cell.chips.map((o) => (
        <div key={occurrenceKey(o)} style={{ borderRadius: 5, outline: handlers.selectedKey === occurrenceKey(o) ? '1.5px solid var(--proto-accent)' : undefined }}>
          <AgendaChip o={o} displayZone={handlers.displayZone} continued={continuesOn(o, day.date, handlers.displayZone)}
            onOpen={handlers.onOpen} onToggleDone={handlers.onToggleDone} />
        </div>
      ))}
      {cell.hidden > 0 && <MoreButton cell={cell} handlers={handlers} />}
    </div>
  );
}

export function AgendaMonthView(props: AgendaMonthViewProps): JSX.Element {
  const L = useVocab();
  const rows = props.grid.length / 7;
  const cells = monthCells(props.grid, props.days, props.displayZone);
  return (
    <div data-agenda-month style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', flex: 'none' }}>
        {weekdayHeaders(props.weekStart, L).map((name) => (
          <span key={name} style={{ padding: '6px 6px 4px', fontSize: 11.5, color: 'var(--proto-faint)' }}>{name}</span>
        ))}
      </div>
      <div role="grid" style={{
        flex: 1, minHeight: 0, display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}>
        {cells.map((cell, i) => <DayCell key={cell.day.date} cell={cell} column={i % 7} onNew={props.onNew} handlers={props} />)}
      </div>
    </div>
  );
}
