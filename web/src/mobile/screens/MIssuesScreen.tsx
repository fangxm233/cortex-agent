import { mobileHeaderBack } from '@/mobile/mobile-navigation';
// 24c 移动端 Issues — the project issue list, drilled from the 项目 page's Issues card (24a → 24c).
// A drill page; back returns to the project panel. Wired to the
// REAL `issues.*` ui-service scope: `issues.list({projectId})` feeds the list; `issues.delete`
// removes the entry from the project's ISSUES.md; `issues.handle` creates a NEW direct session
// carrying the issue full text (then removes the entry) and this screen drills straight into the
// created chat (design: 处理 = 新建会话携带此 issue). First card expanded for an inline decision;
// tapping a collapsed card swaps which one is expanded (same interaction as 1f approvals).
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { IssueInfo } from '@cortex-agent/ui-contract';
import { useTRPC } from '@/lib/trpc';
import { useVocab } from '@/i18n';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { draftStorageKey, saveDraft } from '@/features/session/composer/composer-draft';
import { defaultSelectedId } from '@/features/approvals/approval-center-vm';
import { buildIssuePrompt, toIssueDetail } from '@/features/issues/issues-vm';
import { mLoadStatus } from '@/mobile/ui/kit';
import { MIssuesView } from './MIssuesView';

export function MIssuesScreen() {
  const trpc = useTRPC();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const L = useVocab();
  const { currentProjectId } = useCurrentProject();

  const listQuery = useQuery({
    ...trpc.issues.list.queryOptions({ projectId: currentProjectId ?? '' }),
    enabled: !!currentProjectId,
  });
  const entries = useMemo<IssueInfo[]>(() => listQuery.data ?? [], [listQuery.data]);
  const cards = useMemo(() => entries.map(toIssueDetail), [entries]);

  // Which card is expanded — default to the first; keep valid as the list re-invalidates.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  useEffect(() => {
    setExpandedId((current) => defaultSelectedId(entries, current));
  }, [entries]);

  const invalidate = () => queryClient.invalidateQueries(trpc.issues.list.queryFilter());
  const del = useMutation(trpc.issues.delete.mutationOptions({ onSettled: invalidate }));
  const busy = del.isPending;

  return (
    <MIssuesView
      cards={cards}
      expandedId={expandedId}
      busy={busy}
      load={{ status: mLoadStatus(listQuery), onRetry: () => { void listQuery.refetch(); } }}
      onBack={() => mobileHeaderBack(navigate, '/m/project')}
      onExpand={setExpandedId}
      onDelete={(id) => currentProjectId && del.mutate({ projectId: currentProjectId, id })}
      onHandle={(id) => {
        if (!currentProjectId) return;
        const entry = entries.find((e) => e.id === id);
        if (!entry) return;
        // Pre-fill the new-session draft composer with the issue prompt (editable before send).
        const prompt = buildIssuePrompt(currentProjectId, entry, L);
        const key = draftStorageKey({ isDraft: true, projectId: currentProjectId });
        saveDraft(key, { text: prompt, attachments: [] });
        // Navigate to the draft chat screen.
        navigate('/m/session/new');
        // Remove the issue entry from ISSUES.md in the background.
        del.mutate({ projectId: currentProjectId, id });
      }}
    />
  );
}
