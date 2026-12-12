import type { CSSProperties, ReactNode } from 'react';
import { fmt } from '@/i18n/fmt';
import { useVocab } from '@/i18n';
import { zonedDateKey } from '@/lib/zoned-time';
import { dayHeading, monthTitle, type ListSection, type OverdueBar, type TimelineMonth } from './agenda-vm';
import type { AgendaController } from './useAgendaController';
import { useAgendaListScroll } from './useAgendaListScroll';

// The list as one scroll through past and future months: a hairline with the month's name between
// months, each day with items under a heading that says how far away it is, and today's group as
// the list's home. While tasks are overdue, one red line above today counts them and leads to the
// Tasks tab. The desktop modal and the phone each draw a day's rows their own way.

export type TimelineVariant = 'desktop' | 'mobile';

interface TimelineContext {
  variant: TimelineVariant;
  today: string;
  renderRows: (day: ListSection) => ReactNode;
  overdue: OverdueBar | null;
  onShowTasks: () => void;
}

const INSET: Record<TimelineVariant, string> = { desktop: '2px', mobile: '6px' };

function FaintLine({ variant, anchor, children }: { variant: TimelineVariant; anchor?: string; children: ReactNode }) {
  return <div data-agenda-anchor={anchor} style={{ padding: `3px ${variant === 'mobile' ? 6 : 8}px 6px`, fontSize: 12.5, color: 'var(--proto-faint)' }}>{children}</div>;
}

function OverdueLine({ overdue, variant, onShowTasks }: { overdue: OverdueBar; variant: TimelineVariant; onShowTasks: () => void }) {
  const L = useVocab();
  return (
    <button type="button" data-agenda-overdue-line onClick={onShowTasks} className="hover:underline" style={{
      display: 'flex', alignItems: 'center', gap: 6, border: 0, background: 'transparent', cursor: 'pointer', font: 'inherit',
      padding: `8px ${INSET[variant]} 2px`, fontSize: 12.5, color: 'var(--proto-danger)', textAlign: 'left',
    }}>
      <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: 3, background: 'currentColor' }} />
      {fmt(L.agOverdueLine, { n: overdue.count })}
      <span style={{ color: 'var(--proto-faint)' }}>· {L.agSeeTasks}</span>
    </button>
  );
}

function DayHead({ day, ctx }: { day: ListSection; ctx: TimelineContext }) {
  const L = useVocab();
  const { label, relative } = dayHeading(day.key, ctx.today, L);
  const today = day.key === ctx.today;
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: 8, padding: `${ctx.variant === 'mobile' ? 10 : 12}px ${INSET[ctx.variant]} 3px`,
      fontSize: 12.5, fontWeight: 600, color: today ? 'var(--proto-accent)' : 'var(--proto-ink-2)',
    }}>
      {label}
      {relative && <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--proto-faint)' }}>{relative}</span>}
    </div>
  );
}

function DayBlock({ day, ctx }: { day: ListSection; ctx: TimelineContext }) {
  const L = useVocab();
  return (
    <section data-agenda-section={day.key} data-agenda-anchor={`d:${day.key}`}>
      <DayHead day={day} ctx={ctx} />
      {day.rows.length ? ctx.renderRows(day) : <FaintLine variant={ctx.variant}>{L.agTodayEmpty}</FaintLine>}
    </section>
  );
}

function MonthBody({ month, ctx }: { month: TimelineMonth; ctx: TimelineContext }) {
  const L = useVocab();
  if (!month.loaded || !month.days.length) {
    return <FaintLine variant={ctx.variant} anchor={`m:${month.key}`}>{month.loaded ? L.agEmpty : L.cmLoading}</FaintLine>;
  }
  return <>{month.days.map((day) => (day.kind === 'today' ? (
    <div key={day.key} data-agenda-today>
      {ctx.overdue && <OverdueLine overdue={ctx.overdue} variant={ctx.variant} onShowTasks={ctx.onShowTasks} />}
      <DayBlock day={day} ctx={ctx} />
    </div>
  ) : <DayBlock key={day.key} day={day} ctx={ctx} />))}</>;
}

const SEPARATOR: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '16px 2px 0', fontSize: 12, color: 'var(--proto-faint)' };

export interface AgendaTimelineProps {
  agenda: AgendaController;
  variant: TimelineVariant;
  /** A day's rows; the timeline draws the heading, and the empty line under an empty today. */
  renderRows: (day: ListSection) => ReactNode;
}

export function AgendaTimeline({ agenda, variant, renderRows }: AgendaTimelineProps): JSX.Element {
  const L = useVocab();
  const scroll = useAgendaListScroll(agenda);
  const { months, overdue } = agenda.timeline;
  const ctx: TimelineContext = {
    variant, renderRows, overdue, today: zonedDateKey(agenda.now, agenda.displayZone), onShowTasks: () => agenda.setView('tasks'),
  };
  return (
    <div ref={scroll.scrollerRef} onScroll={scroll.onScroll} data-agenda-list style={{
      flex: 1, minHeight: 0, overflowY: 'auto', overflowAnchor: 'none', padding: variant === 'mobile' ? '0 10px' : '0 18px',
    }}>
      <div ref={scroll.beforeRef} aria-hidden="true" style={{ height: 1 }} />
      {months.map((month) => (
        <section key={month.key} data-agenda-month={month.key}>
          <div data-agenda-separator style={SEPARATOR}>
            {monthTitle(month.month, L)}
            <span aria-hidden="true" style={{ flex: 1, height: 1, background: 'var(--proto-line)' }} />
          </div>
          <MonthBody month={month} ctx={ctx} />
        </section>
      ))}
      <div ref={scroll.afterRef} aria-hidden="true" style={{ height: variant === 'mobile' ? 'calc(20px + env(safe-area-inset-bottom))' : 12 }} />
    </div>
  );
}
