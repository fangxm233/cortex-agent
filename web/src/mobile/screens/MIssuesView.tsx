import type { IssueDetailVm } from '@/features/issues/issues-vm';
import { useVocabOptional, type Vocab } from '@/i18n';
import { MScreen, MDrillHeader, MScrollBody, MButton, MCard, MGroup, MLoadState, MC, M_NUM, type MLoadStatus } from '@/mobile/ui/kit';

export interface MIssuesViewProps {
  cards: IssueDetailVm[];
  /** Which card is expanded (defaults to the first upstream); null when the list is empty. */
  expandedId: string | null;
  busy: boolean;
  onBack: () => void;
  onExpand: (id: string) => void;
  onDelete: (id: string) => void;
  onHandle: (id: string) => void;
  /** The list is still on its way or failed to arrive: the body says so instead of "no issues". */
  load?: { status: MLoadStatus; onRetry: () => void };
}

export function MIssuesView({
  cards,
  expandedId,
  busy,
  onBack,
  onExpand,
  onDelete,
  onHandle,
  load,
}: MIssuesViewProps) {
  const copy = useVocabOptional();
  const waiting = load && load.status !== 'ready' ? load : null;
  return (
    <MScreen
      label="24c Issues"
      header={
        <MDrillHeader onBack={onBack}>
          <div
            style={{ fontSize: 16, fontWeight: 650, color: MC.ink, flex: 'none' }}
          >
            {copy.issuesTitle}
          </div>
          {cards.length > 0 && (
            <span
              style={{
                fontSize: 14,
                color: MC.muted,
                flex: 'none',
                ...M_NUM,
              }}
            >
              {cards.length}
            </span>
          )}
        </MDrillHeader>
      }
    >
      <MScrollBody gap={10}>
        {waiting && <MLoadState status={waiting.status} onRetry={waiting.onRetry} />}
        {!waiting && cards.length === 0 && (
          <div style={{ padding: '40px 0', textAlign: 'center', color: MC.muted, fontSize: 13 }}>
            {copy.isEmptyTitle}
          </div>
        )}
        {splitAtExpanded(cards, expandedId).map((part) => Array.isArray(part)
          ? <MGroup key={part[0].id}>{part.map((card) => <IssueRow key={card.id} card={card} onExpand={onExpand} />)}</MGroup>
          : <ExpandedCard key={part.id} card={part} copy={copy} busy={busy} onDelete={onDelete} onHandle={onHandle} />)}
        {cards.length > 0 && (
          <div
            style={{
              marginTop: 'auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '10px 0 12px',
            }}
          >
            <span style={{ fontSize: 11, color: MC.muted }}>{copy.isFootNote}</span>
          </div>
        )}
      </MScrollBody>
    </MScreen>
  );
}

/** Runs of collapsed issues, with the one expanded issue (the card that asks for a decision) between them. */
function splitAtExpanded(cards: IssueDetailVm[], expandedId: string | null): (IssueDetailVm | IssueDetailVm[])[] {
  const index = cards.findIndex((card) => card.id === expandedId);
  if (index < 0) return cards.length ? [cards] : [];
  const before = cards.slice(0, index);
  const after = cards.slice(index + 1);
  return [...(before.length ? [before] : []), cards[index], ...(after.length ? [after] : [])];
}

// ── collapsed issue — a plain row on the mesh; tap to expand ─────────────────────────────────────
function IssueRow({ card, onExpand }: { card: IssueDetailVm; onExpand: (id: string) => void }) {
  return (
    <div role="button" className="m-press" data-issue-row={card.id} onClick={() => onExpand(card.id)}
      style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44, padding: '11px 14px', boxSizing: 'border-box', cursor: 'pointer' }}>
      <span style={{ fontSize: 13, fontWeight: 600, color: MC.body, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {card.title}
      </span>
      {card.date && <span style={{ fontSize: 12, color: MC.muted, flex: 'none', ...M_NUM }}>{card.date}</span>}
    </div>
  );
}

// ── expanded card — inline decision (24c: date row, title, body fields, 删除/处理) ────────────────
function ExpandedCard({
  card,
  copy,
  busy,
  onDelete,
  onHandle,
}: {
  card: IssueDetailVm;
  copy: Vocab;
  busy: boolean;
  onDelete: (id: string) => void;
  onHandle: (id: string) => void;
}) {
  const fieldSep = copy.issueFieldSep;
  return (
    <MCard padding={0} style={{ overflow: 'hidden' }}>
      <div style={{ padding: '12px 14px 0' }}>
        {/* meta row: real date only — the design's source slot has no markdown field */}
        {card.date && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: MC.muted, ...M_NUM }}>{card.date}</span>
          </div>
        )}
        <div style={{ fontSize: 16, fontWeight: 650, color: MC.ink, lineHeight: 1.4, marginTop: card.date ? 8 : 0 }}>
          {card.title}
        </div>
        {card.desc && (
          <div style={{ fontSize: 12, lineHeight: 1.55, color: MC.sub, marginTop: 4, whiteSpace: 'pre-wrap' }}>
            {card.desc}
          </div>
        )}
        {card.fields.map((f, i) => (
          <div key={`${f.label}-${i}`} style={{ fontSize: 12, lineHeight: 1.55, color: MC.sub, marginTop: 4, whiteSpace: 'pre-wrap' }}>
            <b style={{ color: MC.body }}>{f.label}</b>{fieldSep}{f.text}
          </div>
        ))}
      </div>
      {/* decision buttons (24c: 删除 104px danger outline + 处理 flex ink, 44px touch) */}
      <div style={{ display: 'flex', gap: 8, padding: '12px 14px 14px' }}>
        <MButton variant="danger-outline" disabled={busy} onClick={() => onDelete(card.id)} style={{ flex: 'none', width: 104 }}>
          {copy.isDelete}
        </MButton>
        <MButton variant="ink" disabled={busy} onClick={() => onHandle(card.id)} style={{ flex: 1 }}>
          {copy.isHandle}
        </MButton>
      </div>
    </MCard>
  );
}
