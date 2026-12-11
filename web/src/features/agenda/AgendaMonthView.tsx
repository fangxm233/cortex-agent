import { useState } from 'react';
import { Popover } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { fmt, useVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { continuesOn, dateLabel, dayChips, weekdayHeaders, type GridDay, type WeekStart } from './agenda-vm';
import { AgendaChip } from './AgendaOccurrence';

// The month grid: seven columns, whole weeks, rows sharing the height. A cell shows up to three
// chips (or two and "+N", which opens the day in a popover); clicking the cell's empty space
// starts a new item on that date.

export interface AgendaMonthViewProps {
  grid: GridDay[];
  days: Map<string, AgendaOccurrenceInfo[]>;
  weekStart: WeekStart;
  displayZone: string;
  selectedKey?: string | null;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  onNew: (date: string) => void;
  /** A deadline chip's flag flips done (here and in the "+N" popover). */
  onToggleDone: (o: AgendaOccurrenceInfo) => void;
}

function MoreButton({ day, list, displayZone, onOpen, onToggleDone, more }: {
  day: GridDay; list: AgendaOccurrenceInfo[]; displayZone: string; more: number;
  onOpen: (o: AgendaOccurrenceInfo) => void; onToggleDone: (o: AgendaOccurrenceInfo) => void;
}) {
  const L = useVocab();
  const [open, setOpen] = useState(false);
  const trigger = (
    <button type="button" className={MENU_FOCUS} data-agenda-more={day.date} onClick={(event) => event.stopPropagation()}
      style={{ border: 0, background: 'transparent', padding: '0 4px', height: 17, fontSize: 11, color: 'var(--proto-muted)', cursor: 'pointer', textAlign: 'left' }}>
      {fmt(L.agMore, { n: more })}
    </button>
  );
  return (
    <Popover trigger={trigger} open={open} onOpenChange={setOpen} align="start" layer="modal">
      <div data-agenda-day-popover={day.date} style={{ width: 220, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--proto-ink)', padding: '0 4px 4px' }}>{dateLabel(day.date, L)}</div>
        {list.map((o) => <AgendaChip key={`${o.itemId}@${o.occurrence}`} o={o} displayZone={displayZone}
          continued={continuesOn(o, day.date, displayZone)} onToggleDone={onToggleDone}
          onOpen={(picked) => { setOpen(false); onOpen(picked); }} />)}
      </div>
    </Popover>
  );
}

function dayNumberStyle(day: GridDay): React.CSSProperties {
  return {
    width: 20, height: 20, borderRadius: 10, display: 'grid', placeItems: 'center', fontSize: 11.5,
    fontWeight: day.today ? 650 : 500, fontVariantNumeric: 'tabular-nums',
    color: day.today ? 'var(--ink-solid-fg)' : day.inMonth ? 'var(--proto-ink-2)' : 'var(--proto-faint)',
    background: day.today ? 'var(--proto-accent)' : 'transparent',
  };
}

function DayCell({ day, list, displayZone, onOpen, onNew, onToggleDone, selectedKey }: Omit<AgendaMonthViewProps, 'grid' | 'days' | 'weekStart'> & {
  day: GridDay; list: AgendaOccurrenceInfo[] | undefined;
}) {
  const { chips, more } = dayChips(list);
  return (
    <div role="gridcell" data-agenda-day={day.date} data-today={day.today || undefined} onClick={() => onNew(day.date)}
      style={{
        minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', gap: 1, padding: '3px 3px 2px',
        borderRight: '1px solid var(--proto-line-2)', borderBottom: '1px solid var(--proto-line-2)', cursor: 'default',
        background: day.inMonth ? undefined : 'color-mix(in srgb, var(--proto-line-2) 35%, transparent)',
      }}>
      <span style={dayNumberStyle(day)}>{day.day}</span>
      {chips.map((o) => (
        <div key={`${o.itemId}@${o.occurrence}`} style={{ borderRadius: 5, outline: selectedKey === `${o.itemId}@${o.occurrence}` ? '1.5px solid var(--proto-accent)' : undefined }}>
          <AgendaChip o={o} displayZone={displayZone} continued={continuesOn(o, day.date, displayZone)} onOpen={onOpen} onToggleDone={onToggleDone} />
        </div>
      ))}
      {more > 0 && <MoreButton day={day} list={list ?? []} more={more} displayZone={displayZone} onOpen={onOpen} onToggleDone={onToggleDone} />}
    </div>
  );
}

export function AgendaMonthView(props: AgendaMonthViewProps): JSX.Element {
  const L = useVocab();
  const rows = props.grid.length / 7;
  return (
    <div data-agenda-month style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', flex: 'none' }}>
        {weekdayHeaders(props.weekStart, L).map((name) => (
          <span key={name} style={{ padding: '0 6px 5px', fontSize: 11.5, fontWeight: 550, color: 'var(--proto-muted)' }}>{name}</span>
        ))}
      </div>
      <div role="grid" style={{
        flex: 1, minHeight: 0, display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`, borderTop: '1px solid var(--proto-line-2)', borderLeft: '1px solid var(--proto-line-2)',
      }}>
        {props.grid.map((day) => <DayCell key={day.date} day={day} list={props.days.get(day.date)} displayZone={props.displayZone}
          selectedKey={props.selectedKey} onOpen={props.onOpen} onNew={props.onNew} onToggleDone={props.onToggleDone} />)}
      </div>
    </div>
  );
}
