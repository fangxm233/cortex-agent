import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useLang, useVocab, type Vocab } from '@/i18n';
import { unreadScheduleCount, type ScheduleRow } from '@/features/session/list/schedule-rail';
import { useTeamEnabled } from '@/features/team/useTeamEnabled';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { useConnectionStatus } from '@/features/connection/ConnectionStatusProvider';
import { MScreen, MC } from '@/mobile/ui/kit';
import { MSessionListView, type MSessionListMore } from './MSessionListView';
import { MScheduleSheet } from './MScheduleSheet';
import { buildProjectSessionList, type MSessionRow } from './m-session-list-vm';
import { useStarredGroups } from '@/features/session/list/useStarredGroups';
import { useProjectSessions, useSessionLoaders, useSessionWindow } from '@/features/projects/useProjectSessions';
import { partialProjectCounts } from '@/features/projects/session-window-cache';
import { MProjectSwitchSheet } from './MProjectSwitchSheet';
import { MNewProjectSheet, useNewProjectSheet } from './useMNewProjectSheet';
import { MHomeDrawer } from './MHomeDrawer';
import { MProjectScreen } from './MProjectScreen';
import { mobileHomeView } from '@/mobile/mobile-route-manifest';
import { setProjectsPanel } from '@/mobile/mobile-navigation';

function useSessionListData(currentProjectId: string | null, lang: 'en' | 'zh', L: Vocab) {
  const trpc = useTRPC();
  const team = useTeamEnabled();
  const sessionsQuery = useProjectSessions(currentProjectId, 'direct');
  const scheduledQuery = useProjectSessions(currentProjectId, 'scheduled');
  const schedulesQuery = useQuery(
    trpc.schedules.list.queryOptions({ projectId: currentProjectId ?? undefined }),
  );
  const list = useMemo(
    () => buildProjectSessionList(currentProjectId, sessionsQuery.data ?? [],
      scheduledQuery.data ?? [], schedulesQuery.data ?? [], Date.now(), lang, L, team),
    [currentProjectId, sessionsQuery.data, scheduledQuery.data, schedulesQuery.data, lang, L, team],
  );
  const more = useMoreSessions(currentProjectId, list.rows.length, team);
  return { loading: sessionsQuery.isLoading, more, ...list };
}

/** The project's older sessions, when only its first rows are loaded: "show all" loads the rest. */
function useMoreSessions(projectId: string | null, shownRows: number, team: boolean): MSessionListMore | undefined {
  const window = useSessionWindow().data;
  const { ensureProject } = useSessionLoaders();
  const partial = projectId ? partialProjectCounts(window, projectId) : null;
  if (!projectId || !partial || (team ? partial.ownTop : partial.own) <= shownRows) return undefined;
  return { total: partial.own, onShow: () => { void ensureProject(projectId); } };
}

function useStarsProp(currentProjectId: string | null, starredRows: MSessionRow[]) {
  const stars = useStarredGroups();
  if (!currentProjectId) return undefined;
  return { projectId: currentProjectId, rows: starredRows,
    expanded: !stars.collapsed.has(currentProjectId), onToggle: () => stars.toggle(currentProjectId) };
}

type SessionSheet = 'schedule' | 'projects' | null;

function useProjectSwitcher(setSheet: (sheet: SessionSheet) => void) {
  const navigate = useNavigate();
  const { currentProjectId, setCurrentProject } = useCurrentProject();
  const newProject = useNewProjectSheet(navigate, setCurrentProject);
  const close = () => setSheet(null);
  const pick = (id: string) => { setCurrentProject(id); close(); };
  const createNew = () => { close(); newProject.show(); };
  return { currentProjectId, newProject, close, pick, createNew };
}

function SessionListSheets({ sheet, setSheet, scheduleRows, switcher }: {
  sheet: SessionSheet;
  setSheet: (sheet: SessionSheet) => void;
  scheduleRows: ScheduleRow[];
  switcher: ReturnType<typeof useProjectSwitcher>;
}) {
  const navigate = useNavigate();
  const openRun = (id: string) => { setSheet(null); navigate(`/m/session/${id}`, { replace: true }); };
  return (
    <>
      {sheet === 'schedule' && <MScheduleSheet rows={scheduleRows}
        onOpenSession={openRun} onClose={() => setSheet(null)} />}
      {sheet === 'projects' && <MProjectSwitchSheet currentProjectId={switcher.currentProjectId}
        onPick={switcher.pick} onNewProject={switcher.createNew} onClose={switcher.close} />}
      <MNewProjectSheet project={switcher.newProject} />
    </>
  );
}

// The home stays mounted under the screens opened from it, so it keeps the panel state of the last
// home route it showed rather than closing the panel behind a drill-in.
function useProjectsPanel() {
  const navigate = useNavigate();
  const view = mobileHomeView(useLocation().pathname);
  const lastOpen = useRef(view === 'projects');
  if (view !== null) lastOpen.current = view === 'projects';
  const setOpen = useCallback((open: boolean) => setProjectsPanel(open, navigate), [navigate]);
  return { open: lastOpen.current, setOpen };
}

// The panel's content is built shortly after the list, so the first swipe drags a ready panel.
function usePanelMounted(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (mounted) return;
    if (open) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(true), 300);
    return () => window.clearTimeout(timer);
  }, [mounted, open]);
  return mounted || open;
}

function usePendingApprovals(): number {
  const trpc = useTRPC();
  return useQuery(trpc.approvals.list.queryOptions({ status: 'pending' })).data?.length ?? 0;
}

function ProjectsDrawer({ panel, children }: { panel: ReturnType<typeof useProjectsPanel>; children: ReactNode }) {
  const label = useVocab().projTitle;
  const mounted = usePanelMounted(panel.open);
  return (
    <MHomeDrawer open={panel.open} onOpenChange={panel.setOpen} panelLabel={label}
      panel={mounted ? <MProjectScreen /> : null}>
      {children}
    </MHomeDrawer>
  );
}

export function MSessionListScreen() {
  const navigate = useNavigate();
  const lang = useLang();
  const L = useVocab();
  const presence = useConnectionStatus();
  const [sheet, setSheet] = useState<SessionSheet>(null);
  const switcher = useProjectSwitcher(setSheet);
  const { loading, rows, starredRows, scheduleRows, more } = useSessionListData(switcher.currentProjectId, lang, L);
  const stars = useStarsProp(switcher.currentProjectId, starredRows);
  const panel = useProjectsPanel();
  const needsYou = usePendingApprovals();
  if (loading) {
    return (
      <ProjectsDrawer panel={panel}>
        <MScreen label="1a sessions">
          <div style={{ padding: 16, color: MC.muted, fontSize: 13 }}>{L.slEmpty}</div>
        </MScreen>
      </ProjectsDrawer>
    );
  }
  const scheduled = scheduleRows.length > 0
    ? { unread: unreadScheduleCount(scheduleRows), onOpen: () => setSheet('schedule') } : undefined;
  const project = { name: switcher.currentProjectId, switchLabel: L.projSwitch, onSwitch: () => setSheet('projects') };
  return (
    <ProjectsDrawer panel={panel}>
      <MSessionListView rows={rows} more={more} stars={stars} presence={presence} project={project}
        projects={{ needsYou, onOpen: () => panel.setOpen(true) }} newLabel={L.wbNewSession} scheduled={scheduled}
        onOpen={(id) => navigate(`/m/session/${id}`)} onNew={() => navigate('/m/session/new')} />
      <SessionListSheets sheet={sheet} setSheet={setSheet} scheduleRows={scheduleRows} switcher={switcher} />
    </ProjectsDrawer>
  );
}
