import { EmptyState } from '@/design';
import { useVocab } from '@/i18n';
import type { AgendaOccurrenceInfo } from './agenda-types';
import { continuesOn, occurrenceKey, sectionLabel, type ListSection } from './agenda-vm';
import { AgendaRow } from './AgendaOccurrence';

// The list view: overdue deadlines first, then one section per day.

export interface AgendaListViewProps {
  sections: ListSection[];
  displayZone: string;
  now: number;
  selectedKey?: string | null;
  projectLabel: (projectId: string | undefined) => string | undefined;
  onOpen: (o: AgendaOccurrenceInfo) => void;
  onToggleDone: (o: AgendaOccurrenceInfo) => void;
}

function SectionHead({ section }: { section: ListSection }) {
  const L = useVocab();
  const tone = section.kind === 'overdue' ? 'var(--proto-danger)' : section.kind === 'today' ? 'var(--proto-accent)' : 'var(--proto-muted)';
  return (
    <div data-agenda-section={section.key} style={{ padding: '12px 10px 4px', fontSize: 12, fontWeight: 600, color: tone }}>
      {sectionLabel(section, L)}
    </div>
  );
}

export function AgendaListView({ sections, displayZone, now, selectedKey, projectLabel, onOpen, onToggleDone }: AgendaListViewProps): JSX.Element {
  const L = useVocab();
  if (!sections.length) return <EmptyState title={L.agEmpty} className="h-full" />;
  return (
    <div data-agenda-list style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 12 }}>
      {sections.map((section) => (
        <section key={section.key}>
          <SectionHead section={section} />
          {section.rows.map((o) => (
            <AgendaRow key={occurrenceKey(o)} o={o} displayZone={displayZone} now={now} selected={selectedKey === occurrenceKey(o)}
              withDate={section.kind === 'overdue'} continued={!!section.date && continuesOn(o, section.date, displayZone)} projectLabel={projectLabel(o.projectId)} onOpen={onOpen} onToggleDone={onToggleDone} />
          ))}
        </section>
      ))}
    </div>
  );
}
