import { useVocabOptional } from '@/i18n';
import { MC, M_NUM } from '@/mobile/ui/kit';
import type { AgendaOccurrenceInfo } from '@/features/agenda/agenda-types';
import { upcomingWhen } from '@/features/agenda/agenda-vm';
import { EventDot, TaskRing } from '@/features/agenda/AgendaOccurrence';
import type { AgendaUpcoming } from '@/features/agenda/useAgendaUpcoming';

// The project page's agenda row: the next few items with their day and time (an overdue task's in
// red); the card opens the agenda, a row opens that item.

function Row({ o, upcoming, onOpenItem }: { o: AgendaOccurrenceInfo; upcoming: AgendaUpcoming; onOpenItem: (o: AgendaOccurrenceInfo) => void }) {
  const copy = useVocabOptional();
  return (
    <div data-agenda-card-row={`${o.itemId}@${o.occurrence}`} onClick={(event) => { event.stopPropagation(); onOpenItem(o); }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, minHeight: 22 }}>
      <span style={{ width: 13, display: 'grid', placeItems: 'center', flex: 'none' }}>{o.kind === 'task' ? <TaskRing task={o} size={10} /> : <EventDot projectId={o.projectId} />}</span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.5, color: MC.sub, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.title}</span>
      <span style={{ flex: 'none', fontSize: 12, color: o.overdue ? 'var(--proto-danger)' : MC.muted, ...M_NUM }}>{upcomingWhen(o, upcoming.zone, upcoming.now, copy)}</span>
    </div>
  );
}

export function MAgendaProjectCard({ upcoming, onOpen, onOpenItem }: {
  upcoming: AgendaUpcoming;
  onOpen: () => void;
  onOpenItem: (o: AgendaOccurrenceInfo) => void;
}): JSX.Element {
  const copy = useVocabOptional();
  return (
    <div data-mobile-agenda-card="" className="m-press" role="button" onClick={onOpen} style={{ padding: '12px 14px', borderRadius: 10, cursor: 'pointer', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: MC.ink }}>{copy.agTitle}</span>
        <span aria-hidden="true" style={{ marginLeft: 'auto', fontSize: 17, lineHeight: 1, color: MC.faint }}>›</span>
      </div>
      {upcoming.rows.map((o) => <Row key={`${o.itemId}@${o.occurrence}`} o={o} upcoming={upcoming} onOpenItem={onOpenItem} />)}
      {upcoming.loaded && !upcoming.rows.length && (
        <div style={{ marginTop: 6, fontSize: 13, color: MC.muted }}>{copy.agNothingUpcoming}</div>
      )}
    </div>
  );
}
