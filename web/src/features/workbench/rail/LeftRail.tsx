import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { scheduleRowAction, type ScheduleRow } from '@/features/session/list/schedule-rail';
import { RunListModal } from './RunListModal';
import { useScheduleModal } from '@/features/schedule/useScheduleModal';
import { projectIndexFromKey } from '@/features/session/list/left-rail-projects';
import {
  buildRailTree,
  projectOfSession,
  type RailSessionRow,
} from './rail-tree';
import type { RailSortMode } from './rail-order';
import { RailTree, SearchIcon } from './RailTree';
import { useApprovals } from '@/features/approvals/useApprovals';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { useTeamEnabled } from '@/features/team/useTeamEnabled';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';
import { useLang, useVocab } from '@/i18n';
import { useMarkManyRead } from '@/features/session/live/useMarkSessionRead';
import type { ConnectionDot } from '@/features/connection/connection-status';
import { RailRateLimitStatus, useRateLimitStatus } from '@/features/rate-limit';
import { useSettings } from '@/features/settings/useSettings';
import { IconButton, PlusGlyph } from '@/design';
import { MENU_FOCUS } from '@/design/MenuChrome';
import { usesCommandKey } from '@/lib/desktop-platform';
import { glassPanelStyle } from '@/design/GlassPanel';
import { useRailSessions } from './useRailSessions';
import { useNewProjectModal } from '@/features/projects/useNewProjectModal';
import { setRailCollapsed, useRailCollapsed } from './rail-collapsed';
import { RailResizeHandle } from './RailResizeHandle';
import { loadRailWidth, saveRailWidth } from './rail-width';
import { useNowTick } from '@/lib/useNowTick';
import { useRailTreeState } from './useRailTreeState';

// A 30px square of content inside 8px gutters — the buttons are the widest thing the collapsed
// column ever holds.
const RAIL_COLLAPSED_WIDTH = 46;

// 25c 皮层弧 C — 两弧一核成 C / 由核向外的信号 (scheme.dc.html §25c)
function BrandMark({ size }: { size: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <circle cx={33} cy={32} r={6} fill="var(--brand-badge-core)" />
      <path d="M42.29 23.64A12.5 12.5 0 1 0 42.29 40.36" stroke="var(--brand-badge-arc)" strokeWidth={6} strokeLinecap="round" />
      <path d="M48.6 17.95A21 21 0 1 0 48.6 46.05" stroke="var(--brand-badge-arc)" strokeWidth={6} strokeLinecap="round" />
    </svg>
  );
}

// Brand badge carrying the live UI↔server link as a presence dot on its corner. Binding
// connectivity to the app's own mark says the status in no width, and the word survives in the
// tooltip and in the daemon modal this opens. Exported because the top strip, not this rail, is
// where the brand block now lives — the strip stays visible when the rail is collapsed.
export function BrandBadge({ dot, label, onClick }: { dot: ConnectionDot; label: string; onClick: () => void }): JSX.Element {
  return (
    <div
      role="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      style={{
        position: 'relative',
        width: 26,
        height: 26,
        borderRadius: 'var(--r-chip)',
        background: 'var(--brand-badge-bg)',
        border: '1px solid var(--brand-badge-border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer',
        flex: 'none',
      }}
    >
      <BrandMark size={19} />
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          right: -3,
          bottom: -3,
          width: 9,
          height: 9,
          borderRadius: '50%',
          background: dot.color,
          border: '2px solid var(--glass-2)',
        }}
      />
    </div>
  );
}

// "New session" is a secondary control — hairline, control material, ink text — not an accent
// fill: the accent marks state, and a filled button here outshouted the rows it sits above. Shared
// by the full-width row and the collapsed rail's square so the two read as one control.
function newSessionStyle(hovered: boolean): CSSProperties {
  return {
    border: '1px solid var(--proto-line-4)',
    borderRadius: 'var(--r-control)',
    background: hovered ? 'var(--material-inset-bg)' : 'var(--material-control-bg)',
    boxShadow: 'var(--material-control-shadow)',
    color: 'var(--proto-ink)',
    cursor: 'pointer',
    fontFamily: 'inherit',
  };
}

/** The session list still on its way, or failed with nothing cached: a quiet line above the tree,
 *  so an empty rail never reads as "no sessions". */
function RailLoadState({ loading, failed, onRetry }: { loading: boolean; failed: boolean; onRetry: () => void }): JSX.Element | null {
  const L = useVocab();
  if (!loading && !failed) return null;
  const line: CSSProperties = { margin: '0 12px 8px', padding: '6px 10px', fontSize: 12, flex: 'none' };
  if (!failed) return <div role="status" data-rail-sessions="loading" style={{ ...line, color: 'var(--proto-muted)' }}>{L.wbSessionsLoading}</div>;
  return (
    <div role="alert" data-rail-sessions="error" style={{ ...line, color: 'var(--proto-danger)' }}>
      {L.wbSessionsLoadFailed}
      <button type="button" className={MENU_FOCUS} data-action="retry-sessions" onClick={onRetry}
        style={{ marginLeft: 8, color: 'var(--proto-accent)', cursor: 'pointer' }}>
        {L.cmRetry}
      </button>
    </div>
  );
}

export function LeftRail(): JSX.Element {
  const navigate = useNavigate();
  const trpc = useTRPC();
  const L = useVocab();
  const lang = useLang();
  const collapsed = useRailCollapsed();
  const newProject = useNewProjectModal();
  const rateLimitStatus = useRateLimitStatus();
  const { openSection: openSettingsSection } = useSettings();

  const projectsQuery = useQuery(trpc.projects.list.queryOptions({}));
  // Every query below is UNSCOPED: the tree shows all projects at once, so scoping any of them to a
  // single project would be the exact restriction this rail exists to remove.
  const schedulesQuery = useQuery(trpc.schedules.list.queryOptions({}));
  const scheduleModal = useScheduleModal();
  const teamEnabled = useTeamEnabled();

  const { currentProjectId, setCurrentProject, setProjectOrder } = useCurrentProject();
  const { selectedSessionId, setSelectedSession } = useSelectedSession();

  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const rail = useRailTreeState();
  const railSessions = useRailSessions(rail.view.filter);
  const { directSessions, scheduledSessions, partialCounts, loadProject } = railSessions;
  const { openProject, revealStars, retireDrag } = rail;
  const [runModalId, setRunModalId] = useState<string | null>(null);
  const markMany = useMarkManyRead();
  const [hover, setHover] = useState<string | null>(null);
  // Expanded width is the user's to set (drag the gutter); the collapse animation is switched off
  // while a drag is live, or every move would ease in 220ms behind the pointer.
  const [railWidth, setRailWidth] = useState(loadRailWidth);
  const [resizing, setResizing] = useState(false);
  const onRailResize = (width: number, done: boolean): void => {
    setRailWidth(width);
    setResizing(!done);
    if (done) saveRailWidth(width);
  };

  // One minute-tick `now` feeds both the row ages and the schedule sublines, so a row can never show
  // an age computed against a different clock than its neighbours, and ages advance while idle.
  const now = useNowTick(true, 60_000);
  const tree = useMemo(
    () =>
      buildRailTree({
        projects,
        directSessions,
        scheduledSessions,
        schedules: schedulesQuery.data ?? [],
        selectedSessionId,
        fallbackProjectId: currentProjectId,
        teamEnabled,
        partialCounts,
        ...rail.view,
        now,
        lang,
      }),
    [
      projects, directSessions, scheduledSessions, schedulesQuery.data,
      selectedSessionId, currentProjectId, teamEnabled, partialCounts, rail.view, now, lang,
    ],
  );

  // Reveal a newly selected/starred row once; an explicit collapse can still hide it afterwards.
  const selectedStarProject = [...directSessions, ...scheduledSessions]
    .find((session) => session.sessionId === selectedSessionId && session.starred)?.projectId;
  useEffect(() => {
    if (selectedStarProject) revealStars(selectedStarProject);
  }, [selectedSessionId, selectedStarProject, revealStars]);

  // Publish the exact visible project order for project pickers. A search temporarily filters the
  // tree, so it must not replace the full order shared with the new-session selector.
  const filter = rail.view.filter;
  useEffect(() => {
    if (!filter.trim()) setProjectOrder(tree.projects.map((project) => project.id));
  }, [filter, tree.projects, setProjectOrder]);

  // The tree's notion of "current" is the project owning the selected session. Push it into the
  // shared context so notes and issues follow the chat without the user ever switching project
  // explicitly.
  useEffect(() => {
    if (tree.currentProjectId && tree.currentProjectId !== currentProjectId) {
      setCurrentProject(tree.currentProjectId);
    }
  }, [tree.currentProjectId, currentProjectId, setCurrentProject]);

  // First visit: open the project the workbench already resolved to, so the rail does not greet a
  // new user with 20 closed folders.
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current || !currentProjectId) return;
    seededRef.current = true;
    if (rail.view.expanded.size === 0) openProject(currentProjectId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProjectId]);

  // Any activity change retires an activity-mode drag (the manual order it wrote is kept).
  const activityStamp = directSessions.length + ':' + scheduledSessions.length + ':' +
    directSessions.reduce((max, s) => Math.max(max, Date.parse(s.lastUsedAt || s.createdAt) || 0), 0);
  useEffect(() => {
    retireDrag();
  }, [activityStamp, retireDrag]);

  const openSession = (projectId: string, sessionId: string) => {
    // Both writes leave in the same event: React batches them into one commit, so the selection's
    // project-membership check sees the NEW project and the chat never flashes the old one.
    setCurrentProject(projectId);
    setSelectedSession(sessionId);
    openProject(projectId);
    navigate('/workbench');
  };
  const onOpenSession = (row: RailSessionRow) => openSession(row.projectId, row.sessionId);
  // A selected worker holds its lead open (rail-tree), so collapsing it also moves the selection
  // to the lead.
  const onToggleWorkers = (row: RailSessionRow) => {
    if (!row.workersExpanded || !row.workers?.some((w) => w.selected)) {
      rail.toggleWorkers(row.sessionId);
      return;
    }
    rail.closeWorkers(row.sessionId);
    onOpenSession(row);
  };

  // "+ New" (⌘N) enters draft mode (no server call) — the session is created lazily on first send.
  const newSessionIn = (projectId: string | null) => {
    if (projectId) {
      setCurrentProject(projectId);
      openProject(projectId);
    }
    setSelectedSession('__draft__');
    navigate('/workbench');
  };
  // ⌘N itself is bound by the menu registry (shell/menu/useMenuShortcuts) — File → New session —
  // so the rail no longer keeps its own listener for it, only the hint.
  const onNewSession = () => newSessionIn(null);
  const newSessionAccel = usesCommandKey() ? '⌘N' : 'Ctrl+N';

  const onOverview = (projectId: string) => {
    setCurrentProject(projectId);
    navigate('/overview');
  };

  // ⌘1–9 follows the tree's visible order and is an explicit switch: expand the folder and open its
  // most recent session (plain folder clicks only expand).
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const openSessionRef = useRef(openSession);
  openSessionRef.current = openSession;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const idx = projectIndexFromKey(e.key);
      if (idx === null) return;
      const node = treeRef.current.projects.filter((p) => !p.empty)[idx];
      if (!node) return;
      e.preventDefault();
      const first = node.sessions[0] ?? node.starredSessions[0];
      if (first) openSessionRef.current(first.projectId, first.sessionId);
      else openProject(node.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openProject]);

  const visibleProjectIds = (): string[] => tree.projects.map((p) => p.id);
  const onSort = (mode: RailSortMode) => rail.sortBy(mode, visibleProjectIds());
  const onReorder = (draggedId: string, targetId: string) => rail.reorder(draggedId, targetId, visibleProjectIds());

  // From the collapsed rail: expand first, then open the field — the caller is one icon wide and
  // has nowhere to show what the search finds.
  const openSearchExpanded = () => {
    setRailCollapsed(false);
    rail.openSearch();
  };

  // Click routing: repeat → run-list modal; once with a run → open the session; a live schedule with
  // no runs yet → edit modal.
  const scheduleRows = useMemo(
    () => tree.projects.flatMap((p) => p.schedules),
    [tree.projects],
  );
  const runModalRow = runModalId ? scheduleRows.find((r) => r.scheduleId === runModalId) ?? null : null;
  const onScheduleRow = (row: ScheduleRow) => {
    const action = scheduleRowAction(row);
    if (action.type === 'modal') setRunModalId(row.scheduleId);
    else if (action.type === 'open') {
      const project = projectOfSession(action.sessionId, directSessions, scheduledSessions);
      if (project) openSession(project, action.sessionId);
    } else scheduleModal.openEdit(action.schedule);
  };

  // Approval center: real `approvals.list` pending count — the ALL-projects aggregate (the queue
  // has no per-project scope).
  const approvals = useApprovals();
  const approvalsQuery = useQuery(trpc.approvals.list.queryOptions({ status: 'pending' }));
  const pendingCount = approvalsQuery.data?.length ?? 0;
  const hasPendingApprovals = pendingCount > 0;
  const pendingLabel =
    pendingCount + ' ' + (pendingCount > 1 ? L.approvalsPending : L.approvalPending);

  const hp = (key: string) => ({
    onMouseEnter: () => setHover(key),
    onMouseLeave: () => setHover((h) => (h === key ? null : h)),
  });
  const isHover = (key: string) => hover === key;

  // Keep the current folder visible inside the tree's scroller. The tree stays mounted while the
  // rail is collapsed (display:none), so re-expanding runs this again and lands on the right folder.
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (collapsed || !tree.currentProjectId) return;
    const selector = `[data-project-row="${CSS.escape(tree.currentProjectId)}"]`;
    treeScrollRef.current?.querySelector(selector)?.scrollIntoView({ block: 'nearest' });
  }, [tree.currentProjectId, tree.projects.length, collapsed]);

  // COLLAPSED RAIL — this width cannot hold a tree, and the icon-per-project column it used to hold
  // was a second, worse navigator: no session titles, no ages, everything past the ninth project
  // scrolled out of reach. So the fold keeps only what stays true here — starting a session,
  // searching (which expands first), and the approvals queue. The brand badge and Settings moved to
  // the top strip, which never folds; new project stays in File → New project and in the expanded
  // tree's own header.
  const railDivider = <div aria-hidden="true" style={{ width: 20, height: 1, background: 'var(--proto-line)', margin: '3px 0', flex: 'none' }} />;
  const renderCollapsedRail = () => (
    <nav
      aria-label={L.lrRailNavigation}
      style={{ width: RAIL_COLLAPSED_WIDTH - 1, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '12px 0' }}
    >
      {/* The expanded rail's "New session" row, folded to its glyph: the same outlined control, so
          the one bordered square in the column is what says "start here". */}
      <button
        type="button"
        aria-label={L.wbNewSession}
        title={`${L.wbNewSession} · ${newSessionAccel}`}
        onClick={onNewSession}
        className={MENU_FOCUS}
        {...hp('crail:new')}
        style={{
          ...newSessionStyle(isHover('crail:new')),
          width: 30,
          height: 30,
          borderRadius: 9,
          padding: 0,
          flex: 'none',
          display: 'grid',
          placeItems: 'center',
        }}
      >
        <PlusGlyph size={14} />
      </button>
      {railDivider}
      {/* Searching means reading results, and results need the full width — so this opens the rail
          with the field already focused rather than searching inside the fold. */}
      <IconButton label={L.wbFilterSessions} onClick={openSearchExpanded}>
        <SearchIcon />
      </IconButton>
      <div style={{ flex: 1, minHeight: 8 }} />
      {hasPendingApprovals && (
        // A plain amber number: amber already says "waiting on you", so it needs no filled badge.
        <IconButton label={pendingLabel} onClick={() => approvals.open()}>
          <span style={{ font: '600 13px var(--font-ui)', fontVariantNumeric: 'tabular-nums', color: 'var(--proto-amber-text)' }}>
            {pendingCount}
          </span>
        </IconButton>
      )}
    </nav>
  );

  // The wrapper exists for the resize handle: the pane clips (overflow:hidden), and the handle has
  // to reach past its rim into the gutter.
  return (
    <div style={{ position: 'relative', flex: 'none', display: 'flex', minHeight: 0 }}>
      <div
        data-pane="left"
        data-collapsed={collapsed || undefined}
        style={{
          width: collapsed ? RAIL_COLLAPSED_WIDTH : railWidth,
          transition: resizing ? 'none' : 'width 220ms cubic-bezier(0.22, 1, 0.36, 1)',
          flex: 'none',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          ...glassPanelStyle,
        }}
      >
        {collapsed && renderCollapsedRail()}
        {/* The expanded tree stays mounted at its full width while collapsed, so it keeps its scroll
            position and the pane slides out of view instead of reflowing into the fold's width. */}
        <div
          ref={treeScrollRef}
          style={{ display: collapsed ? 'none' : 'flex', flexDirection: 'column', flex: 1, minHeight: 0, width: railWidth }}
        >
          {/* The rail's one action gets a full row rather than a text link competing with a section
              heading. The wrapper carries the column's top inset: the brand block moved to the top
              strip, which is where the rail's first row used to get its air. */}
          <div style={{ padding: '12px 12px 10px', flex: 'none' }}>
            <button
              type="button"
              {...hp('newsess')}
              onClick={onNewSession}
              className={MENU_FOCUS}
              style={{
                ...newSessionStyle(isHover('newsess')),
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                height: 34,
                padding: '0 10px',
                boxSizing: 'border-box',
                textAlign: 'left',
                fontSize: 13,
                fontWeight: 550,
              }}
            >
              <PlusGlyph size={14} />
              {L.wbNewSession}
              <span style={{ marginLeft: 'auto', fontSize: 11.5, fontWeight: 400, color: 'var(--proto-faint)' }}>{newSessionAccel}</span>
            </button>
          </div>

          <RailLoadState loading={railSessions.loading} failed={railSessions.failed} onRetry={railSessions.retry} />
          <RailTree
            nodes={tree.projects}
            projectCount={projects.length}
            sort={rail.view.sort}
            onSort={onSort}
            filter={filter}
            onFilter={rail.setFilter}
            searchOpen={rail.searchOpen}
            onToggleSearch={rail.toggleSearch}
            onNewProject={() => newProject.open()}
            onToggleProject={rail.toggleProject}
            onToggleSchedules={rail.toggleSchedules}
            onToggleStars={rail.toggleStars}
            onToggleWorkers={onToggleWorkers}
            onShowAll={(projectId) => { rail.showAllIn(projectId); loadProject(projectId); }}
            onShowFewer={rail.showFewer}
            onOpenSession={onOpenSession}
            onNewSessionIn={newSessionIn}
            onOverview={onOverview}
            onScheduleRow={onScheduleRow}
            onReorder={onReorder}
            now={now}
          />

          {/* attention zone — everything that appears intermittently and asks for attention stacks
              here, at the foot of the column, so the rows above keep a fixed layout no matter what
              the system is doing. */}
          {(rateLimitStatus || hasPendingApprovals) && (
            <div style={{ margin: '0 10px 10px', display: 'flex', flexDirection: 'column', gap: 8, flex: 'none' }}>
              <RailRateLimitStatus status={rateLimitStatus} onOpenSession={openSession}
                onAdjust={() => openSettingsSection('usage')} />
              {hasPendingApprovals && (
                // The one card in the rail, because it is the one thing here the user must act on —
                // but a quiet one: a faint amber field, the amber dot and a line of text. The dot
                // already says "waiting on you"; a lift shadow on top of it only shouted.
                <button
                  type="button"
                  {...hp('approval')}
                  onClick={() => approvals.open()}
                  className={MENU_FOCUS}
                  style={{
                    // Matches the rate-limit banner above it (RailRateLimitStatus): one flat row height.
                    height: 34,
                    padding: '0 12px',
                    background: 'var(--proto-amber-bg)',
                    border: '1px solid ' + (isHover('approval') ? 'var(--proto-amber)' : 'var(--proto-amber-border)'),
                    borderRadius: 'var(--r-control)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    cursor: 'pointer',
                    flex: 'none',
                    fontFamily: 'inherit',
                    textAlign: 'left',
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      background: 'var(--proto-amber)',
                      flex: 'none',
                    }}
                  />
                  <span style={{ fontSize: 12.5, color: 'var(--proto-ink-2)', fontWeight: 550, fontVariantNumeric: 'tabular-nums' }}>{pendingLabel}</span>
                  <span aria-hidden="true" style={{ marginLeft: 'auto', color: 'var(--proto-amber-text)', fontSize: 12 }}>→</span>
                </button>
              )}
            </div>
          )}
        </div>


        {runModalRow && (
          <RunListModal
            row={runModalRow}
            selectedSessionId={selectedSessionId ?? null}
            onOpenRun={(sessionId) => {
              setRunModalId(null);
              const project = projectOfSession(sessionId, directSessions, scheduledSessions);
              if (project) openSession(project, sessionId);
            }}
            onManage={
              runModalRow.schedule
                ? () => {
                    setRunModalId(null);
                    scheduleModal.openEdit(runModalRow.schedule!);
                  }
                : undefined
            }
            onMarkAllRead={markMany.markManyRead}
            markAllPending={markMany.pending}
            onClose={() => setRunModalId(null)}
          />
        )}

      </div>
      {!collapsed && <RailResizeHandle width={railWidth} onResize={onRailResize} />}
    </div>
  );
}
