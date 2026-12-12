import { continuesOn, occurrenceKey, type ListSection } from './agenda-vm';
import { AgendaRow } from './AgendaOccurrence';
import { AgendaTimeline } from './AgendaTimeline';
import type { AgendaController } from './useAgendaController';

// The desktop list: the continuous timeline with one-line rows. A past-due task stays on its own
// day, red, with its ring.

export interface AgendaListViewProps {
  agenda: AgendaController;
  projectLabel: (projectId: string | undefined) => string | undefined;
}

export function AgendaListView({ agenda, projectLabel }: AgendaListViewProps): JSX.Element {
  const renderRows = (day: ListSection) => day.rows.map((o) => (
    <AgendaRow key={occurrenceKey(o)} o={o} displayZone={agenda.displayZone} selected={agenda.selectedKey === occurrenceKey(o)}
      continued={continuesOn(o, day.key, agenda.displayZone)} projectLabel={projectLabel(o.projectId)}
      onOpen={agenda.openOccurrence} onToggleDone={agenda.toggleDone} />
  ));
  return <AgendaTimeline agenda={agenda} variant="desktop" renderRows={renderRows} />;
}
