import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useVocab } from '@/i18n';
import { projectInitials } from '@/features/session/list/session-groups';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { MProjectView, type MProjectViewProps } from './MProjectView';
import { MAgendaProjectCard } from './MAgendaProjectCard';
import { useAgendaUpcoming } from '@/features/agenda/useAgendaUpcoming';
import { agendaItemPath } from './m-notification-routing';
import type { UsageNavState } from './MUsageScreen';
import { pendingApprovalCounts } from './m-project-vm';
import { useProjectSwitchRows } from './useMProjectSwitch';
import { MNewProjectSheet, useNewProjectSheet, type NewProjectSheet } from './useMNewProjectSheet';
import { MobileRateLimitSheet, useRateLimitStatus } from '@/features/rate-limit';
import { useNotesResource } from '@/features/notes/useNotesResource';
import { buildMNotesVm } from './m-notes-vm';
import { useAllSessions } from '@/features/projects/useProjectSessions';
import { setProjectsPanel } from '@/mobile/mobile-navigation';
import { useDeleteProject } from '@/features/projects/useDeleteProject';

type PanelQuery = { isError: boolean; data: unknown; refetch: () => Promise<unknown> };

/** A panel query that failed with nothing to show: its count would read as a real zero. */
function failedQueries(queries: PanelQuery[]): PanelQuery[] {
  return queries.filter((query) => query.isError && query.data === undefined);
}

function useProjectQueries(projectId: string) {
  const trpc = useTRPC();
  const projects = useQuery({ ...trpc.projects.list.queryOptions({}), refetchOnMount: false });
  const sessions = useAllSessions('direct');
  const scopedCost = useQuery({ ...trpc.cost.summary.queryOptions({ projectId: projectId || undefined }), enabled: !!projectId });
  const globalCost = useQuery(trpc.cost.summary.queryOptions({}));
  const approvals = useQuery(trpc.approvals.list.queryOptions({ status: 'pending' }));
  const issues = useQuery({ ...trpc.issues.list.queryOptions({ projectId }), enabled: !!projectId });
  const failed = failedQueries([projects, sessions, scopedCost, globalCost, approvals, issues]);
  return {
    projects: projects.data ?? [],
    sessions: sessions.data ?? [],
    scopedCost: scopedCost.data ?? null,
    globalCost: globalCost.data,
    approvals: approvals.data ?? [],
    issues: issues.data ?? [],
    loadError: failed.length > 0
      ? { onRetry: () => { for (const query of failed) void query.refetch(); } }
      : undefined,
  };
}

function useCurrentCard(
  projectId: string,
  queries: ReturnType<typeof useProjectQueries>,
  scopedApprovals: number,
) {
  return useMemo(() => {
    if (!projectId) return null;
    return { id: projectId, initials: projectInitials(projectId), needsYou: scopedApprovals, cost: queries.scopedCost };
  }, [projectId, scopedApprovals, queries.scopedCost]);
}

function ProjectOverlays({ rate, rateOpen, closeRate, project }: { rate: ReturnType<typeof useRateLimitStatus>; rateOpen: boolean; closeRate: () => void; project: NewProjectSheet }) {
  return (
    <>
      {rateOpen && rate && <MobileRateLimitSheet status={rate} onClose={closeRate} />}
      <MNewProjectSheet project={project} />
    </>
  );
}

function useRateLimitSheet() {
  const rate = useRateLimitStatus();
  const [rateOpen, setRateOpen] = useState(false);
  useEffect(() => { if (!rate) setRateOpen(false); }, [rate]);
  return { rate, rateOpen, setRateOpen };
}

/** The Projects panel's content; the home screen hosting it keeps the session list live. */
export function MProjectScreen() {
  const navigate = useNavigate();
  const L = useVocab();
  const { currentProjectId, setCurrentProject } = useCurrentProject();
  const projectId = currentProjectId ?? '';
  const queries = useProjectQueries(projectId);
  const { notes, busy: notesBusy, add: addNote } = useNotesResource(projectId);
  const notesVm = useMemo(() => buildMNotesVm(notes, Date.now(), L), [notes, L]);
  // Project-attributed approval buckets: current project + 全局 (null) drive the amber bar and the
  // current card's 需要你; other projects' counts ride their switch-row badges.
  const approvalCounts = useMemo(() => pendingApprovalCounts(queries.approvals), [queries.approvals]);
  const scopedApprovals = projectId ? approvalCounts.byProject[projectId] ?? 0 : 0;
  const current = useCurrentCard(projectId, queries, scopedApprovals);
  const switchRows = useProjectSwitchRows(projectId, {
    projects: queries.projects, sessions: queries.sessions,
    globalByProject: queries.globalCost?.byProject, approvalsByProject: approvalCounts.byProject,
  });
  const { rate, rateOpen, setRateOpen } = useRateLimitSheet();
  const upcoming = useAgendaUpcoming(3);
  const project = useNewProjectSheet(navigate, setCurrentProject);
  const issues = useMemo(() => ({ count: queries.issues.length, previews: queries.issues.slice(0, 2).map((issue) => issue.title) }), [queries.issues]);
  // Switching closes the panel onto the new project's sessions.
  const onSwitch = (id: string) => { setCurrentProject(id); setProjectsPanel(false, navigate); };
  const deleteProject = useDeleteProject();
  const onDeleteProject = projectId && projectId !== 'general'
    ? () => void deleteProject(projectId, queries.sessions.filter((s) => s.projectId === projectId).length)
    : undefined;
  const viewProps: MProjectViewProps = {
    current, pendingApprovals: scopedApprovals + approvalCounts.global, globalPendingApprovals: approvalCounts.global, issues,
    notesVm, notesBusy, switchRows, rateLimitStatus: rate,
    agendaCard: <MAgendaProjectCard upcoming={upcoming} onOpen={() => navigate('/m/agenda')}
      onOpenItem={(o) => navigate(agendaItemPath(o.itemId, o.occurrence))} />,
    onOpenRateLimit: () => setRateOpen(true), onIssues: () => navigate('/m/issues'), onNotes: () => navigate('/m/notes'), onAddNote: addNote,
    onApprovals: () => navigate('/m/approvals'), onMemory: () => navigate('/m/memory'),
    onUsage: () => navigate('/m/settings/usage', { state: { from: 'project' } satisfies UsageNavState }), onSettings: () => navigate('/m/settings'), onSwitch, onNewProject: project.show,
    onDeleteProject, loadError: queries.loadError,
  };
  return <><MProjectView {...viewProps} /><ProjectOverlays rate={rate} rateOpen={rateOpen} closeRate={() => setRateOpen(false)} project={project} /></>;
}
