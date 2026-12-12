import type { CSSProperties, ReactNode } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useVocab, type Vocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { projectColor } from './agenda-color';
import { clockSpan, dateLabel, occurrenceDay, occurrenceKey, originalZoneLabel, startClock } from './agenda-vm';
import { CheckGlyph } from './AgendaGlyphs';

// The two kinds' marks and the rows built on them. An event is a dot (a bar in the list) in its
// project's colour; a task is a ring in that colour that marks it done, red once overdue, struck
// through when done. Month cells use the one-line chip; the list uses the row.

const ONE_LINE: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const DONE_TEXT: CSSProperties = { textDecoration: 'line-through', color: 'var(--proto-faint)' };

/** What a task's ring needs: whether it is done, overdue, and whose it is. */
export interface RingSubject {
  status: 'open' | 'done';
  overdue: boolean;
  projectId?: string;
}

export function EventDot({ projectId, size = 6 }: { projectId?: string; size?: number }): JSX.Element {
  return <span aria-hidden="true" style={{ width: size, height: size, borderRadius: size, flex: 'none', background: projectColor(projectId).solid }} />;
}

/** The list's event mark: a short upright bar. */
export function EventBar({ projectId, height = 16 }: { projectId?: string; height?: number }): JSX.Element {
  return <span aria-hidden="true" style={{ width: 3, height, borderRadius: 2, flex: 'none', background: projectColor(projectId).solid }} />;
}

function ringColor(task: RingSubject): string {
  if (task.status === 'done') return 'var(--proto-faint)';
  return task.overdue ? 'var(--proto-danger)' : projectColor(task.projectId).solid;
}

/** A task's ring. Given `onToggle` it is the done checkbox (its own click, not the row's); `hit`
 *  grows the target past the drawn ring (44px on a phone). */
export function TaskRing({ task, size = 10, onToggle, hit }: {
  task: RingSubject; size?: number; onToggle?: () => void; hit?: number;
}): JSX.Element {
  const L = useVocab();
  const done = task.status === 'done';
  const color = ringColor(task);
  const ring = (
    <span aria-hidden="true" className="agenda-ring" style={{
      width: size, height: size, boxSizing: 'border-box', borderRadius: size, flex: 'none', display: 'grid', placeItems: 'center',
      border: `1.5px solid ${color}`, background: done ? color : 'transparent', color: 'var(--proto-card)',
    }}>{done && <CheckGlyph size={Math.max(6, size - 5)} />}</span>
  );
  if (!onToggle) return ring;
  const label = done ? L.agMarkOpen : L.agMarkDone;
  const box = hit ?? size + 6;
  return (
    <button type="button" role="checkbox" aria-checked={done} aria-label={label} title={label} data-agenda-ring className={MENU_FOCUS}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      style={{
        width: box, height: box, margin: -(box - size) / 2, flex: 'none', display: 'grid', placeItems: 'center',
        padding: 0, border: 0, borderRadius: box, background: 'transparent', cursor: 'pointer',
      }}>
      {ring}
    </button>
  );
}

function titleStyle(o: AgendaOccurrenceInfo, base: CSSProperties): CSSProperties {
  if (o.status === 'done') return { ...base, ...DONE_TEXT };
  return o.overdue ? { ...base, color: 'var(--proto-danger)' } : base;
}

export interface AgendaChipProps {
  o: AgendaOccurrenceInfo;
  displayZone: string;
  /** The chip sits on a later day of a multi-day item, so it shows no start time. */
  continued?: boolean;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  /** Given: a task's ring is its done toggle. */
  onToggleDone?: (o: AgendaOccurrenceInfo) => void;
}

/** A month cell's line: dot or ring, time, title. */
export function AgendaChip({ o, displayZone, continued = false, onOpen, onToggleDone }: AgendaChipProps): JSX.Element {
  const L = useVocab();
  const toggle = onToggleDone && (() => onToggleDone(o));
  return (
    <div role="button" tabIndex={0} className={`agenda-chip ${MENU_FOCUS} hover:bg-proto-line-2`} data-agenda-chip={occurrenceKey(o)}
      onClick={(event) => { event.stopPropagation(); onOpen(o); }}
      onKeyDown={(event) => { if (event.key === 'Enter') { event.stopPropagation(); onOpen(o); } }}
      style={{
        display: 'flex', alignItems: 'center', gap: 5, width: '100%', minWidth: 0, height: 19, padding: '0 4px', boxSizing: 'border-box',
        borderRadius: 5, fontSize: 12, lineHeight: '19px', cursor: 'pointer', color: 'var(--proto-ink-2)',
      }}>
      {o.kind === 'task' ? <TaskRing task={o} onToggle={toggle} /> : <EventDot projectId={o.projectId} />}
      {!o.allDay && !continued && (
        <span style={{ flex: 'none', fontSize: 11.5, fontVariantNumeric: 'tabular-nums', color: o.overdue && o.status === 'open' ? 'var(--proto-danger)' : 'var(--proto-muted)' }}>
          {startClock(o, displayZone, L)}
        </span>
      )}
      <span style={titleStyle(o, { ...ONE_LINE, minWidth: 0, flex: 1 })}>{o.title}</span>
    </div>
  );
}

export interface AgendaRowProps {
  o: AgendaOccurrenceInfo;
  displayZone: string;
  selected?: boolean;
  /** The project's name, right-aligned (left out while the list is filtered to one). */
  projectLabel?: string;
  /** Phone density: 44px rows with a second line for place or project. */
  touch?: boolean;
  /** The row sits on a later day of a multi-day item: it reads all day, without a start time. */
  continued?: boolean;
  /** Listed away from its day (the phone month's overdue group): its day goes under the time. */
  dated?: boolean;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  onToggleDone: (o: AgendaOccurrenceInfo) => void;
}

function RowMark({ o, touch, onToggleDone }: Pick<AgendaRowProps, 'o' | 'touch' | 'onToggleDone'>) {
  if (o.kind === 'event') return <EventBar projectId={o.projectId} height={touch ? 22 : 16} />;
  return <TaskRing task={o} size={touch ? 15 : 13} hit={touch ? 40 : 22} onToggle={() => onToggleDone(o)} />;
}

/** The line under the time: an event's end on the phone (`10:00` over `–11:00`), the day of a row
 *  listed away from it, or the item's own zone when it reads differently. */
function timeLines(props: Pick<AgendaRowProps, 'o' | 'displayZone' | 'touch' | 'continued' | 'dated'>, L: Vocab): { start: string; sub: string | null; zoned: boolean } {
  const { o, displayZone, touch, continued, dated } = props;
  const original = continued ? null : originalZoneLabel(o, displayZone, L);
  const span = continued ? L.agAllDay : clockSpan(o, displayZone, L);
  if (dated) return { start: span, sub: dateLabel(occurrenceDay(o, displayZone), L), zoned: false };
  const [start, end] = touch && !continued ? span.split('–') : [span];
  if (touch && end) return { start, sub: `–${end}`, zoned: false };
  return { start, sub: original, zoned: !!original };
}

function RowTime(props: Pick<AgendaRowProps, 'o' | 'displayZone' | 'touch' | 'continued' | 'dated'>) {
  const L = useVocab();
  const { o, touch } = props;
  const { start, sub, zoned } = timeLines(props, L);
  const overdue = o.overdue && o.status === 'open';
  return (
    <span style={{
      width: touch ? 80 : 118, flex: 'none', fontSize: 12.5, lineHeight: 1.25, fontVariantNumeric: 'tabular-nums',
      color: overdue ? 'var(--proto-danger)' : 'var(--proto-muted)', ...(touch ? {} : ONE_LINE),
    }}>
      {start}
      {sub && <small data-agenda-original-tz={zoned || undefined}
        style={{ fontSize: touch ? 10 : 11, color: 'var(--proto-faint)', ...(touch ? { display: 'block', whiteSpace: 'nowrap' } : { marginLeft: 5 }) }}>{sub}</small>}
    </span>
  );
}

function DesktopText({ o, projectLabel }: Pick<AgendaRowProps, 'o' | 'projectLabel'>) {
  return (
    <>
      <span style={titleStyle(o, { ...ONE_LINE, flex: '0 0 auto', maxWidth: '70%', color: 'var(--proto-ink)' })}>{o.title}</span>
      {o.location && <span style={{ ...ONE_LINE, minWidth: 0, flex: '0 1 auto', color: 'var(--proto-faint)' }}>· {o.location}</span>}
      {projectLabel && <span data-agenda-project style={{ ...ONE_LINE, marginLeft: 'auto', paddingLeft: 12, flex: 'none', maxWidth: 160, fontSize: 12, color: 'var(--proto-faint)' }}>{projectLabel}</span>}
    </>
  );
}

function TouchText({ o, projectLabel }: Pick<AgendaRowProps, 'o' | 'projectLabel'>) {
  const second = [o.location, projectLabel].filter(Boolean).join(' · ');
  return (
    <span style={{ flex: 1, minWidth: 0, lineHeight: 1.3 }}>
      <span style={titleStyle(o, { ...ONE_LINE, display: 'block', fontSize: 14, color: 'var(--proto-ink)' })}>{o.title}</span>
      {second && <small style={{ ...ONE_LINE, display: 'block', fontSize: 11.5, color: 'var(--proto-faint)' }}>{second}</small>}
    </span>
  );
}

function RowShell({ o, selected, touch, onOpen, children }: Pick<AgendaRowProps, 'o' | 'selected' | 'touch' | 'onOpen'> & { children: ReactNode }) {
  return (
    <div role="button" tabIndex={0} className={`agenda-row ${MENU_FOCUS} ${selected ? '' : 'hover:bg-proto-line-2'}`} data-agenda-row={occurrenceKey(o)}
      aria-current={selected || undefined} onClick={() => onOpen(o)} onKeyDown={(event) => { if (event.key === 'Enter') onOpen(o); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, cursor: 'pointer', fontSize: 13,
        ...(touch
          ? { minHeight: 44, padding: '4px 6px', borderBottom: '1px solid var(--proto-line-2)' }
          : { height: 30, padding: '0 6px', borderRadius: 7 }),
        background: selected ? 'color-mix(in srgb, var(--proto-accent) 8%, transparent)' : undefined,
      }}>
      {children}
    </div>
  );
}

/** A list row: `time | bar or ring | title · place | project`; on a phone the place and project
 *  move to a second line. */
export function AgendaRow(props: AgendaRowProps): JSX.Element {
  const { o, touch = false } = props;
  return (
    <RowShell o={o} selected={props.selected} touch={touch} onOpen={props.onOpen}>
      <RowTime o={o} displayZone={props.displayZone} touch={touch} continued={props.continued} dated={props.dated} />
      <RowMark o={o} touch={touch} onToggleDone={props.onToggleDone} />
      {touch ? <TouchText o={o} projectLabel={props.projectLabel} /> : <DesktopText o={o} projectLabel={props.projectLabel} />}
    </RowShell>
  );
}
