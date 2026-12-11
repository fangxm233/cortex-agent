import type { CSSProperties } from 'react';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { useLang, useVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { clockSpan, datedClock, occurrenceCountdown, originalZoneLabel, startClock } from './agenda-vm';
import { CheckGlyph, FlagGlyph, PinGlyph, RepeatGlyph } from './AgendaGlyphs';

// One occurrence as a month-cell chip and as a list row. A deadline carries the accent and a flag
// (danger once overdue); a done one is struck through in a faint tone; a repeating one shows the
// loop mark.

/** The milestone ◆: green, apart from the accent event dot, the deadline flag and overdue red. */
export const MILESTONE_COLOR = 'var(--proto-success)';

export function occurrenceColor(o: AgendaOccurrenceInfo): string {
  if (o.status === 'done') return 'var(--proto-faint)';
  if (o.kind === 'milestone') return MILESTONE_COLOR;
  if (o.kind !== 'deadline') return 'var(--proto-ink)';
  return o.overdue ? 'var(--proto-danger)' : 'var(--proto-accent)';
}

const DONE_TEXT: CSSProperties = { textDecoration: 'line-through' };

/** A milestone's ◆, drawn as a turned square so it sits on the text line like the event dot. */
export function MilestoneDiamond({ size = 6, color = MILESTONE_COLOR }: { size?: number; color?: string }): JSX.Element {
  return <span aria-hidden="true" style={{ width: size, height: size, flex: 'none', margin: '0 2px', background: color, transform: 'rotate(45deg)', borderRadius: 1 }} />;
}

/** A memo's mark where a kind is named (the import preview): a small open box, as for a to-do. */
export function MemoMark({ size = 8 }: { size?: number }): JSX.Element {
  return <span aria-hidden="true" style={{ width: size, height: size, flex: 'none', boxSizing: 'border-box', border: '1.5px solid currentColor', borderRadius: 2 }} />;
}

export function KindMark({ o }: { o: AgendaOccurrenceInfo }): JSX.Element {
  if (o.kind === 'deadline') return <span style={{ color: occurrenceColor(o), display: 'inline-flex' }}><FlagGlyph size={10} /></span>;
  if (o.kind === 'milestone') return <MilestoneDiamond />;
  const dot = o.status === 'done' ? 'var(--proto-line-3)' : 'var(--proto-accent)';
  return <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 3, background: dot, flex: 'none', margin: '0 2px' }} />;
}

/** A deadline chip's flag doubles as its done toggle: on hover or focus it turns into a small
 *  checkbox, and a click flips done without opening the item. */
function ChipDoneToggle({ o, onToggle }: { o: AgendaOccurrenceInfo; onToggle: (o: AgendaOccurrenceInfo) => void }) {
  const L = useVocab();
  const done = o.status === 'done';
  const label = done ? L.agMarkOpen : L.agMarkDone;
  return (
    <button type="button" role="checkbox" aria-checked={done} aria-label={label} title={label} data-agenda-chip-done className={MENU_FOCUS}
      onClick={(event) => { event.stopPropagation(); onToggle(o); }}
      style={{ flex: 'none', width: 14, height: 14, display: 'grid', placeItems: 'center', padding: 0, border: 0, borderRadius: 3, background: 'transparent', color: 'inherit', cursor: 'pointer' }}>
      <span className="inline-flex group-hover:hidden group-focus-within:hidden"><FlagGlyph size={10} /></span>
      <span aria-hidden="true" className="hidden place-items-center group-hover:grid group-focus-within:grid" style={{
        width: 11, height: 11, boxSizing: 'border-box', borderRadius: 3, border: `1.3px solid ${done ? 'var(--proto-accent)' : 'currentColor'}`,
        background: done ? 'var(--proto-accent)' : 'transparent', color: 'var(--proto-card)',
      }}>{done && <CheckGlyph size={7} />}</span>
    </button>
  );
}

export interface AgendaChipProps {
  o: AgendaOccurrenceInfo;
  displayZone: string;
  /** The chip sits on a later day of a multi-day item, so it shows no start time. */
  continued?: boolean;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  /** Given: a deadline's flag is its done toggle. */
  onToggleDone?: (o: AgendaOccurrenceInfo) => void;
}

export function AgendaChip({ o, displayZone, continued = false, onOpen, onToggleDone }: AgendaChipProps): JSX.Element {
  const L = useVocab();
  const toggle = o.kind === 'deadline' && onToggleDone;
  return (
    <div className="agenda-chip group" data-agenda-chip={`${o.itemId}@${o.occurrence}`}
      onClick={(event) => { event.stopPropagation(); onOpen(o); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 4, width: '100%', minWidth: 0, height: 19, padding: '0 4px', borderRadius: 5,
        background: o.kind === 'deadline' && o.status === 'open' ? 'var(--proto-accent-bg)' : 'transparent',
        color: occurrenceColor(o), fontSize: 11.5, lineHeight: '19px', cursor: 'pointer',
      }}>
      {toggle ? <ChipDoneToggle o={o} onToggle={toggle} /> : <KindMark o={o} />}
      <button type="button" className={MENU_FOCUS} style={{
        display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0, height: '100%', padding: 0, border: 0,
        background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
      }}>
        {!o.allDay && !continued && <span style={{ flex: 'none', color: 'var(--proto-muted)', fontVariantNumeric: 'tabular-nums' }}>{startClock(o, displayZone, L)}</span>}
        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...(o.status === 'done' ? DONE_TEXT : null) }}>{o.title}</span>
        {o.repeating && <span style={{ flex: 'none', color: 'var(--proto-faint)' }}><RepeatGlyph size={9} /></span>}
      </button>
    </div>
  );
}

/** The done box of a deadline or a memo. `touch` keeps the 15px mark but grows the hit box to 44px,
 *  reaching past the row padding on the side (`edge`) it sits. */
export function DoneBox({ done, onToggle, label, touch = false, edge = 'end' }: {
  done: boolean; onToggle: () => void; label: string; touch?: boolean; edge?: 'start' | 'end';
}): JSX.Element {
  const touchMargin = edge === 'end' ? '-14px -14px -14px 0' : '-14px 0 -14px -14px';
  return (
    <button type="button" role="checkbox" aria-checked={done} aria-label={label} title={label} className={MENU_FOCUS}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      style={{
        width: touch ? 44 : 15, height: touch ? 44 : 15, margin: touch ? touchMargin : 0, flex: 'none',
        display: 'grid', placeItems: 'center', padding: 0, border: 0, background: 'transparent', cursor: 'pointer',
      }}>
      <span style={{
        width: 15, height: 15, boxSizing: 'border-box', display: 'grid', placeItems: 'center', borderRadius: 4,
        border: `1.5px solid ${done ? 'var(--proto-accent)' : 'var(--proto-line-4)'}`,
        background: done ? 'var(--proto-accent)' : 'transparent', color: 'var(--proto-card)',
      }}>{done && <CheckGlyph size={9} />}</span>
    </button>
  );
}

function RowMeta({ o, projectLabel }: { o: AgendaOccurrenceInfo; projectLabel?: string }) {
  if (!o.location && !projectLabel) return null;
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 11.5, color: 'var(--proto-muted)' }}>
      {o.location && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0 }}>
        <PinGlyph size={10} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.location}</span>
      </span>}
      {projectLabel && <span data-agenda-project style={{ flex: 'none', padding: '0 6px', borderRadius: 'var(--r-chip)', background: 'var(--proto-line-2)', color: 'var(--proto-ink-2)' }}>{projectLabel}</span>}
    </span>
  );
}

export interface AgendaRowProps {
  o: AgendaOccurrenceInfo;
  displayZone: string;
  now: number;
  selected?: boolean;
  projectLabel?: string;
  /** Phone density: taller rows, larger title, 44px done box. */
  touch?: boolean;
  /** Show the day with the clock: the row sits outside its day's group (overdue). */
  withDate?: boolean;
  /** The row sits on a later day of a multi-day item: it reads all day, without a start time. */
  continued?: boolean;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  onToggleDone: (o: AgendaOccurrenceInfo) => void;
}

function RowClock({ o, displayZone, touch, withDate, continued }: {
  o: AgendaOccurrenceInfo; displayZone: string; touch: boolean; withDate: boolean; continued: boolean;
}) {
  const L = useVocab();
  const original = continued ? null : originalZoneLabel(o, displayZone, L);
  const clock = continued ? L.agAllDay : withDate ? datedClock(o, displayZone, L) : clockSpan(o, displayZone, L);
  return (
    <span style={{ width: touch ? 84 : 92, flex: 'none', fontSize: 12, color: 'var(--proto-muted)', fontVariantNumeric: 'tabular-nums', lineHeight: 1.35 }}>
      {clock}
      {original && <span data-agenda-original-tz style={{ display: 'block', fontSize: 10.5, color: 'var(--proto-faint)' }}>{original}</span>}
    </span>
  );
}

export function AgendaRow({
  o, displayZone, now, selected, projectLabel, touch = false, withDate = false, continued = false, onOpen, onToggleDone,
}: AgendaRowProps): JSX.Element {
  const L = useVocab();
  const lang = useLang();
  const countdown = occurrenceCountdown(o, now, L, lang);
  return (
    <div role="button" tabIndex={0} className={`agenda-row ${MENU_FOCUS}`} data-agenda-row={`${o.itemId}@${o.occurrence}`}
      aria-current={selected || undefined} onClick={() => onOpen(o)}
      onKeyDown={(event) => { if (event.key === 'Enter') onOpen(o); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, minHeight: touch ? 52 : 38, padding: touch ? '8px 14px' : '5px 10px',
        borderRadius: touch ? 0 : 8, cursor: 'pointer',
        background: selected ? 'var(--proto-line-2)' : undefined,
      }}>
      <RowClock o={o} displayZone={displayZone} touch={touch} withDate={withDate} continued={continued} />
      <KindMark o={o} />
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, fontSize: touch ? 14.5 : 13, color: occurrenceColor(o) === 'var(--proto-faint)' ? 'var(--proto-muted)' : 'var(--proto-ink)' }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...(o.status === 'done' ? DONE_TEXT : null) }}>{o.title}</span>
          {o.repeating && <span title={L.agRepeats} style={{ color: 'var(--proto-faint)', flex: 'none' }}><RepeatGlyph /></span>}
        </span>
        <RowMeta o={o} projectLabel={projectLabel} />
      </span>
      {countdown && <span style={{ flex: 'none', fontSize: 11.5, color: occurrenceColor(o), fontVariantNumeric: 'tabular-nums' }}>{countdown}</span>}
      {o.kind === 'deadline' && <DoneBox done={o.status === 'done'} label={o.status === 'done' ? L.agMarkOpen : L.agMarkDone}
        touch={touch} onToggle={() => onToggleDone(o)} />}
    </div>
  );
}
