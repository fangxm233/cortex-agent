import { useVocabOptional } from '@/i18n';
import { MC, M_NUM } from '@/mobile/ui/kit';
import type { AgendaOccurrenceInfo } from '@/features/agenda/agenda-types';
import { weekdayHeaders, type GridDay, type WeekStart } from '@/features/agenda/agenda-vm';
import { MILESTONE_COLOR } from '@/features/agenda/AgendaOccurrence';

// The phone's compact month: day numbers with up to three marks (dots for events, squares for
// deadlines, a green ◆ for milestones, faint once done). Tapping a day filters the list under it; tapping it again clears.

function dotStyle(o: AgendaOccurrenceInfo): React.CSSProperties {
  const done = o.status === 'done';
  if (o.kind === 'milestone') return { width: 5, height: 5, borderRadius: 1, transform: 'rotate(45deg) scale(0.9)', background: MILESTONE_COLOR };
  if (o.kind === 'deadline') {
    const tone = done ? MC.faint : o.overdue ? 'var(--proto-danger)' : 'var(--proto-accent)';
    return { width: 5, height: 5, borderRadius: 1.5, background: tone };
  }
  return { width: 5, height: 5, borderRadius: 3, background: done ? MC.faint : 'var(--proto-ink-3)' };
}

function DayButton({ day, list, selected, onPick }: {
  day: GridDay; list: AgendaOccurrenceInfo[] | undefined; selected: boolean; onPick: (date: string) => void;
}) {
  const dots = (list ?? []).slice(0, 3);
  return (
    <button type="button" data-agenda-mday={day.date} aria-pressed={selected} onClick={() => onPick(day.date)} style={{
      height: 44, border: 0, padding: 0, background: 'transparent', display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'center', gap: 3, cursor: 'pointer', opacity: day.inMonth ? 1 : 0.4,
    }}>
      <span style={{
        width: 28, height: 28, borderRadius: 14, display: 'grid', placeItems: 'center', fontSize: 14, ...M_NUM,
        fontWeight: day.today || selected ? 650 : 500,
        color: selected ? 'var(--ink-solid-fg)' : day.today ? 'var(--proto-accent)' : MC.ink,
        background: selected ? 'var(--proto-accent)' : 'transparent',
      }}>{day.day}</span>
      <span style={{ display: 'flex', gap: 2, height: 5 }}>{dots.map((o) => <span key={`${o.itemId}@${o.occurrence}`} style={dotStyle(o)} />)}</span>
    </button>
  );
}

export function MAgendaMonth({ grid, days, weekStart, selected, onPick }: {
  grid: GridDay[];
  days: Map<string, AgendaOccurrenceInfo[]>;
  weekStart: WeekStart;
  selected: string | null;
  onPick: (date: string) => void;
}): JSX.Element {
  const copy = useVocabOptional();
  return (
    <div data-agenda-mmonth style={{ padding: '0 8px' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)' }}>
        {weekdayHeaders(weekStart, copy).map((name) => (
          <span key={name} style={{ textAlign: 'center', fontSize: 11.5, fontWeight: 550, color: MC.muted, paddingBottom: 4 }}>{name}</span>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)' }}>
        {grid.map((day) => <DayButton key={day.date} day={day} list={days.get(day.date)} selected={selected === day.date} onPick={onPick} />)}
      </div>
    </div>
  );
}
