import type { CSSProperties, ReactNode } from 'react';
import { MC } from '@/design/mobile-tokens';
import { fmt } from '@/i18n/fmt';
import { useVocab } from '@/i18n';
import { dateLabel, monthTitle, type ListSection, type OverdueBar, type TimelineMonth } from './agenda-vm';
import { ChevronGlyph } from './AgendaGlyphs';
import type { AgendaController } from './useAgendaController';
import { useAgendaListScroll } from './useAgendaListScroll';

// The list as one scroll through past and future months: a small sticky separator per month, the
// days with items under it, and today's group as the list's home, with a bar above it while
// deadlines are overdue. The desktop modal and the phone each draw a day their own way.

export type TimelineVariant = 'desktop' | 'mobile';

interface TimelineContext {
  variant: TimelineVariant;
  renderDay: (day: ListSection) => ReactNode;
  bar: OverdueBar | null;
  onJumpOverdue: () => void;
}

// A separator pins over its own month's rows: on the desktop sheet a card surface that hides them at
// every glass strength; on the phone the frosted glass the screen header takes over scrolled rows.
const SEPARATOR: Record<TimelineVariant, CSSProperties> = {
  desktop: { padding: '5px 10px', background: 'var(--proto-card)' },
  mobile: { padding: '5px 14px', background: MC.glass, backdropFilter: MC.glassFilter, WebkitBackdropFilter: MC.glassFilter },
};

const FAINT_PADDING: Record<TimelineVariant, string> = { desktop: '8px 10px', mobile: '10px 14px' };

const BAR: Record<TimelineVariant, CSSProperties> = {
  desktop: { width: 'calc(100% - 12px)', margin: '8px 6px 0', padding: '5px 10px' },
  mobile: { width: 'calc(100% - 28px)', margin: '12px 14px 0', padding: '9px 12px' },
};

function FaintLine({ variant, anchor, children }: { variant: TimelineVariant; anchor?: string; children: ReactNode }) {
  return <div data-agenda-anchor={anchor} style={{ padding: FAINT_PADDING[variant], fontSize: 12, color: 'var(--proto-faint)' }}>{children}</div>;
}

function OverdueBarButton({ bar, variant, onJump }: { bar: OverdueBar; variant: TimelineVariant; onJump: () => void }) {
  const L = useVocab();
  return (
    <button type="button" data-agenda-overdue-bar onClick={onJump} style={{
      display: 'flex', alignItems: 'center', gap: 6, boxSizing: 'border-box', border: 0, borderRadius: 8, cursor: 'pointer',
      background: 'var(--proto-danger-bg)', color: 'var(--proto-danger)', fontSize: 12, fontWeight: 600, textAlign: 'left', ...BAR[variant],
    }}>
      <ChevronGlyph dir="up" size={11} />
      {fmt(L.agOverdueBar, { n: bar.count, date: dateLabel(bar.date, L) })}
    </button>
  );
}

function DayBlock({ day, ctx }: { day: ListSection; ctx: TimelineContext }) {
  const L = useVocab();
  return (
    <section data-agenda-section={day.key} data-agenda-anchor={`d:${day.key}`}>
      {ctx.renderDay(day)}
      {!day.rows.length && <FaintLine variant={ctx.variant}>{L.agEmpty}</FaintLine>}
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
      {ctx.bar && <OverdueBarButton bar={ctx.bar} variant={ctx.variant} onJump={ctx.onJumpOverdue} />}
      <DayBlock day={day} ctx={ctx} />
    </div>
  ) : <DayBlock key={day.key} day={day} ctx={ctx} />))}</>;
}

export interface AgendaTimelineProps {
  agenda: AgendaController;
  variant: TimelineVariant;
  /** A day's heading and rows; the timeline adds the empty line under today when it has none. */
  renderDay: (day: ListSection) => ReactNode;
}

export function AgendaTimeline({ agenda, variant, renderDay }: AgendaTimelineProps): JSX.Element {
  const L = useVocab();
  const scroll = useAgendaListScroll(agenda);
  const { months, overdue } = agenda.timeline;
  const ctx: TimelineContext = {
    variant, renderDay, bar: overdue, onJumpOverdue: () => { if (overdue) agenda.jumpTo({ kind: 'date', date: overdue.date }); },
  };
  return (
    <div ref={scroll.scrollerRef} onScroll={scroll.onScroll} data-agenda-list style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowAnchor: 'none' }}>
      <div ref={scroll.beforeRef} aria-hidden="true" style={{ height: 1 }} />
      {months.map((month) => (
        <section key={month.key} data-agenda-month={month.key}>
          <div data-agenda-separator style={{
            position: 'sticky', top: 0, zIndex: 1, fontSize: 11.5, fontWeight: 600, color: 'var(--proto-muted)',
            borderBottom: '1px solid var(--proto-line-2)', ...SEPARATOR[variant],
          }}>{monthTitle(month.month, L)}</div>
          <MonthBody month={month} ctx={ctx} />
        </section>
      ))}
      <div ref={scroll.afterRef} aria-hidden="true" style={{ height: variant === 'mobile' ? 'calc(20px + env(safe-area-inset-bottom))' : 12 }} />
    </div>
  );
}
