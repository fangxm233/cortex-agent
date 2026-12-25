import { useMemo } from 'react';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import { fmt, useVocabOptional } from '@/i18n';
import { TeamRosterPanel, WorkerDotStack } from '@/features/team/TeamRoster';
import { teamRoster, teamSummary, teamSummaryText } from '@/features/team/worker-roster';
import { ActivityChip, CHIP_TEXT } from '@/features/session/rail/ActivityChip';
import { MBottomSheet, M_NUM } from '@/mobile/ui/kit';

// Team mode on mobile: a lead's chat carries its team as one capsule above the composer; tapping it
// opens the team list in a sheet. A worker opens from the sheet. The phone's session list nests
// workers under their lead and never shows them as rows of their own, so this capsule is the only way
// to a worker: it stays while the lead has any worker at all, inactive ones included.

const CHIP_DOTS = 3;

export function hasWorkers(workers: SessionInfo[] | undefined): boolean {
  return (workers?.length ?? 0) > 0;
}

/** A few of the workers' dots and how many there are, in words (2 个 worker). Once every worker has
 *  gone inactive it reads 闲置 3 in a quieter ink, so the team is still one tap away. */
export function MTeamChip({ workers, onOpen }: { workers: SessionInfo[]; onOpen: () => void }): JSX.Element {
  const L = useVocabOptional();
  const { active, inactive } = useMemo(() => teamRoster(workers), [workers]);
  const dormant = active.length === 0;
  const text = dormant ? fmt(L.wbTeamInactive, { n: inactive.length }) : teamSummary(active, L).workers;
  const label = `${L.wbTeamWorkers} · ${dormant ? text : teamSummaryText(active, L)}`;
  return (
    <ActivityChip data="team" label={label} floating onClick={onOpen}>
      <WorkerDotStack workers={(dormant ? inactive : active).slice(0, CHIP_DOTS)} />
      <span data-team-dormant={dormant ? '' : undefined}
        style={{ ...CHIP_TEXT, flex: 'none', ...M_NUM, ...(dormant ? { color: 'var(--proto-muted)' } : null) }}>
        {text}
      </span>
    </ActivityChip>
  );
}

export function MTeamSheet({ workers, onOpen, onClose }: {
  workers: SessionInfo[];
  onOpen: (sessionId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const roster = useMemo(() => teamRoster(workers), [workers]);
  return (
    <MBottomSheet onClose={onClose}>
      <div data-team-sheet="">
        <TeamRosterPanel roster={roster} touch onOpen={onOpen} />
      </div>
    </MBottomSheet>
  );
}
