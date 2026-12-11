import { useVocab } from '@/i18n';
import { continuesOn, occurrenceKey, sectionLabel, type ListSection } from './agenda-vm';
import { AgendaRow } from './AgendaOccurrence';
import { AgendaTimeline } from './AgendaTimeline';
import type { AgendaController } from './useAgendaController';

// The desktop list: the continuous timeline, each day a small heading over its rows. A past-due
// deadline sits on its own day, red, with its checkbox.

export interface AgendaListViewProps {
  agenda: AgendaController;
  projectLabel: (projectId: string | undefined) => string | undefined;
}

function SectionHead({ section }: { section: ListSection }) {
  const L = useVocab();
  return (
    <div style={{ padding: '12px 10px 4px', fontSize: 12, fontWeight: 600, color: section.kind === 'today' ? 'var(--proto-accent)' : 'var(--proto-muted)' }}>
      {sectionLabel(section, L)}
    </div>
  );
}

export function AgendaListView({ agenda, projectLabel }: AgendaListViewProps): JSX.Element {
  const renderDay = (day: ListSection) => (
    <>
      <SectionHead section={day} />
      {day.rows.map((o) => (
        <AgendaRow key={occurrenceKey(o)} o={o} displayZone={agenda.displayZone} now={agenda.now} selected={agenda.selectedKey === occurrenceKey(o)}
          continued={continuesOn(o, day.key, agenda.displayZone)} projectLabel={projectLabel(o.projectId)}
          onOpen={agenda.openOccurrence} onToggleDone={agenda.toggleDone} />
      ))}
    </>
  );
  return <AgendaTimeline agenda={agenda} variant="desktop" renderDay={renderDay} />;
}
