import { useLangOptional, useVocabOptional } from '@/i18n';
import { MC, M_NUM } from '@/mobile/ui/kit';
import type { AgendaOccurrenceInfo } from '@/features/agenda/agenda-types';
import { deadlineCountdown, relativeDay, startClock } from '@/features/agenda/agenda-vm';
import { KindMark, occurrenceColor } from '@/features/agenda/AgendaOccurrence';
import type { AgendaUpcoming } from '@/features/agenda/useAgendaUpcoming';

// The project page's agenda row: the next few items with their day and time; the card opens the
// agenda, a row opens that item.

function when(o: AgendaOccurrenceInfo, upcoming: AgendaUpcoming, copy: ReturnType<typeof useVocabOptional>, lang: ReturnType<typeof useLangOptional>): string {
  if (o.overdue) return deadlineCountdown(o, upcoming.now, copy, lang);
  return `${relativeDay(o, upcoming.zone, upcoming.now, copy)} ${startClock(o, upcoming.zone, copy)}`;
}

function Row({ o, upcoming, onOpenItem }: { o: AgendaOccurrenceInfo; upcoming: AgendaUpcoming; onOpenItem: (o: AgendaOccurrenceInfo) => void }) {
  const copy = useVocabOptional();
  const lang = useLangOptional();
  return (
    <div data-agenda-card-row={`${o.itemId}@${o.occurrence}`} onClick={(event) => { event.stopPropagation(); onOpenItem(o); }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, minHeight: 22 }}>
      <span style={{ width: 13, display: 'grid', placeItems: 'center', flex: 'none' }}><KindMark o={o} /></span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.5, color: MC.sub, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.title}</span>
      <span style={{ flex: 'none', fontSize: 12, color: o.overdue ? occurrenceColor(o) : MC.muted, ...M_NUM }}>{when(o, upcoming, copy, lang)}</span>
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
