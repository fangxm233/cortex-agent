import type { QueryParams, SessionInfo, SessionWindow, UiServiceDeps } from '../types.js';
import type { Session } from '@store/session-registry-repo.js';
import { effectiveBackendSessionId } from '@store/session-registry-repo.js';
import { sessionTotalsCarry } from '@store/session-totals-repo.js';
import {
  addTotalsAcc, emptyTotalsAcc, foldExecution, toSessionTotals,
  type SessionTotalsAcc,
} from '@store/session-totals.js';
import { isTeamWorker } from '@domain/sessions/team.js';
import { countWaitingOn } from './waitpoints.js';
import { selectSessionWindow, type WindowCandidate } from './session-window.js';

// The session list surfaces: the whole list (`sessions.list`, kept for older clients and narrow
// filters), the rail's window of it (`sessions.window`), one session (`sessions.get`) and a title
// search (`sessions.search`). They pick records differently and share one row builder, which only
// ever builds the rows it is going to send.

interface LastRun { startedAt: string; numTurns: number; costUsd: number | null }

/** Everything a row needs beyond its own record, computed once per response. */
interface RowContext {
  lastRun: Map<string, LastRun>;
  totals: Map<string, SessionTotalsAcc>;
  waitingOn: Map<string, number>;
  routedLeads: Set<string>;
  supportsCompaction: (backend: string) => boolean;
}

/** One pass over the execution registry: each session's last COMPLETED run (turn count and cost of
 *  the same run) and its cumulative totals, plus the archive carry for runs already pruned. Keyed by
 *  the run's session id, not its channel: a subagent run inherits its parent's channel but carries
 *  no session id, and must not shadow the session's own run. */
async function runHistory(deps: UiServiceDeps): Promise<Pick<RowContext, 'lastRun' | 'totals'>> {
  const carry = await sessionTotalsCarry.read().catch(() => null);
  const totals = new Map<string, SessionTotalsAcc>();
  const lastRun = new Map<string, LastRun>();
  for (const e of deps.executionRegistry.getAll()) {
    foldExecution(totals, e, carry?.carriedThrough ?? null);
    const runSessionId: string | undefined = e?.session?.sessionId ?? undefined;
    const numTurns: unknown = e?.metrics?.numTurns;
    if (!runSessionId || typeof numTurns !== 'number') continue;
    const startedAt: string = e?.runtime?.startedAt ?? '';
    const costUsd: unknown = e?.metrics?.costUsd;
    const prev = lastRun.get(runSessionId);
    if (!prev || startedAt.localeCompare(prev.startedAt) >= 0) {
      lastRun.set(runSessionId, { startedAt, numTurns, costUsd: typeof costUsd === 'number' ? costUsd : null });
    }
  }
  for (const [sessionId, carried] of Object.entries<SessionTotalsAcc>(carry?.sessions ?? {})) {
    totals.set(sessionId, addTotalsAcc(totals.get(sessionId) ?? emptyTotalsAcc(), carried));
  }
  return { lastRun, totals };
}

/** Active waitpoints and monitors per session, by the same ownership rule as `waitpoints.list`. */
async function waitingOnFor(deps: UiServiceDeps, records: Session[]): Promise<Map<string, number>> {
  const armed = (await deps.waitpointRegistry.list())
    .filter(wp => wp.state === 'armed' || wp.delivery.pending || wp.delivery.inFlight === true);
  const monitors = (await deps.monitorRegistry?.list()) ?? [];
  return countWaitingOn([...armed, ...monitors], records.map(s => ({ sessionId: s.sessionId, channel: s.channel ?? null })));
}

/** Leads that still exist: a worker blocked on a question waits on its lead, not on the user. */
async function existingLeads(deps: UiServiceDeps, records: Session[]): Promise<Set<string>> {
  const routed = new Set<string>();
  for (const leadId of new Set(records.filter(s => isTeamWorker(s)).map(s => s.teamLeadId as string))) {
    if (await deps.sessionStore.getById(leadId).catch(() => null)) routed.add(leadId);
  }
  return routed;
}

function compactionByBackend(deps: UiServiceDeps): (backend: string) => boolean {
  const known = new Map<string, boolean>();
  return (backend) => {
    if (!known.has(backend)) known.set(backend, deps.supportsSessionCompaction({ backend }));
    return known.get(backend)!;
  };
}

async function rowContext(deps: UiServiceDeps, records: Session[]): Promise<RowContext> {
  return {
    ...(await runHistory(deps)),
    waitingOn: await waitingOnFor(deps, records),
    routedLeads: await existingLeads(deps, records),
    supportsCompaction: compactionByBackend(deps),
  };
}

/** Unread = activity (lastUsedAt, bumped at turn end) after the last view (lastReadAt). Legacy
 *  direct records without lastReadAt read as read; a scheduled run nobody opened is unread. Workers
 *  never carry unread state. */
function isUnread(s: Session): boolean {
  if (s.teamLeadId) return false;
  if (s.origin === 'scheduled') return !s.lastReadAt || s.lastUsedAt > s.lastReadAt;
  return !!s.lastReadAt && s.lastUsedAt > s.lastReadAt;
}

/** Fields that come from the record alone. */
function recordFields(s: Session): Omit<SessionInfo, LiveField | 'todos' | 'contextCompactionSupported' | 'totals'> {
  return {
    sessionId: s.sessionId,
    backendSessionId: effectiveBackendSessionId(s),
    projectId: s.projectId,
    backend: s.backend,
    kind: s.kind,
    origin: s.origin ?? 'direct',
    scheduleId: s.scheduleId ?? null,
    boardId: s.boardId ?? null,
    teamLeadId: s.teamLeadId ?? null,
    workerName: s.workerName ?? null,
    workerBrief: s.workerBrief ?? null,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    resumable: s.kind !== 'scheduled',
    label: s.label ?? null,
    starred: s.starred ?? false,
    labelRenamed: s.labelRenamed ?? false,
    selection: s.selection ?? null,
    agentName: s.agentName ?? null,
    clean: s.clean === true,
    workspaceDir: s.workspaceDir ?? null,
    ...(s.clean === true ? { allowedPaths: s.allowedPaths ?? [] } : {}),
    contextUsage: s.contextUsage ?? null,
    unread: isUnread(s),
    lastReadAt: s.lastReadAt ?? null,
  };
}

type LiveField = 'running' | 'backgroundRunning' | 'awaitingInput' | 'waitingOn' | 'waitingOnLead' | 'numTurns' | 'costUsd';

/** Busy and blocked state. A live foreground turn (an execution of THIS session, not its channel)
 *  wins over a background hold; turn count and cost are the last completed run's while idle and
 *  unknown during a turn. Only a pending blocking ask or plan turns the dot amber; a worker's goes
 *  to its lead instead. */
function liveFields(deps: UiServiceDeps, ctx: RowContext, s: Session): Pick<SessionInfo, LiveField> {
  const state = deps.runningExecutions.sessionState(s.sessionId);
  const inTurn = state.executionId !== null;
  const bgHeld = !inTurn && state.backgroundRunning;
  const blockedAsk = deps.getPendingAskUser(s.channel)?.blocking === true;
  const blockedPlan = !!deps.getPendingPlan(s.channel);
  const routedToLead = isTeamWorker(s) && ctx.routedLeads.has(s.teamLeadId as string);
  const lastRun = ctx.lastRun.get(s.sessionId);
  return {
    running: inTurn || bgHeld,
    backgroundRunning: bgHeld,
    awaitingInput: !routedToLead && (blockedAsk || blockedPlan),
    waitingOn: ctx.waitingOn.get(s.sessionId) ?? 0,
    waitingOnLead: routedToLead ? Number(blockedAsk) + Number(blockedPlan) : 0,
    numTurns: inTurn ? state.numTurns : (lastRun?.numTurns ?? null),
    costUsd: inTurn ? null : (lastRun?.costUsd ?? null),
  };
}

function toSessionInfo(deps: UiServiceDeps, ctx: RowContext, s: Session): SessionInfo {
  return {
    ...recordFields(s),
    todos: deps.getSessionTodos(s.sessionId) ?? null,
    contextCompactionSupported: ctx.supportsCompaction(s.backend),
    ...liveFields(deps, ctx, s),
    totals: toSessionTotals(ctx.totals.get(s.sessionId)),
  };
}

// ── Derived titles ──────────────────────────────────────────────────
// A session with no persisted label is titled by its first user message. New sessions get a label at
// their first turn, so this only serves old ones; the text never changes, so it is read once per
// process (per history store) and at most LABEL_DERIVE_CAP new reads happen per response.

const LABEL_DERIVE_CAP = 80;
const derivedLabels = new WeakMap<object, Map<string, string | null>>();

function labelMemo(deps: UiServiceDeps): Map<string, string | null> {
  let memo = derivedLabels.get(deps.conversationHistory);
  if (!memo) derivedLabels.set(deps.conversationHistory, memo = new Map());
  return memo;
}

/** Read the first-message titles not yet known for these label-less sessions. */
async function primeDerivedLabels(deps: UiServiceDeps, items: Array<{ sessionId: string; label?: string | null }>): Promise<void> {
  const memo = labelMemo(deps);
  let fresh = 0;
  for (const item of items) {
    if (item.label?.trim() || memo.has(item.sessionId)) continue;
    if (fresh++ >= LABEL_DERIVE_CAP) return;
    const first = await deps.conversationHistory.getFirstUserText(item.sessionId).catch(() => null);
    memo.set(item.sessionId, first ? first.slice(0, 60) : null);
  }
}

function titleOf(deps: UiServiceDeps, s: { sessionId: string; label?: string | null }): string | null {
  return s.label?.trim() ? s.label : (labelMemo(deps).get(s.sessionId) ?? s.label ?? null);
}

export async function buildSessionInfos(deps: UiServiceDeps, records: Session[]): Promise<SessionInfo[]> {
  const ctx = await rowContext(deps, records);
  const infos = records.map(s => toSessionInfo(deps, ctx, s));
  await primeDerivedLabels(deps, infos);
  for (const info of infos) info.label = titleOf(deps, info);
  return infos;
}

// ── sessions.list ───────────────────────────────────────────────────

/** Every session, project by project; a session whose project is gone is left out. */
async function listAll(deps: UiServiceDeps): Promise<Session[]> {
  const results: Session[] = [];
  for (const p of deps.projectStore.list()) results.push(...await deps.sessionStore.listByProject(p.id));
  return results;
}

async function listRecords(deps: UiServiceDeps, params: QueryParams<'sessions.list'>): Promise<Session[]> {
  const { projectId, resumable, origin } = params;
  if (origin) return deps.sessionStore.listByOrigin(origin, projectId);
  if (resumable) return deps.sessionStore.listResumable(projectId);
  if (projectId) return deps.sessionStore.listByProject(projectId);
  return listAll(deps);
}

export async function handleSessionsList(deps: UiServiceDeps, params: QueryParams<'sessions.list'>): Promise<SessionInfo[]> {
  const records = await listRecords(deps, params);
  const { boardId } = params;
  return buildSessionInfos(deps, boardId ? records.filter(s => s.boardId === boardId) : records);
}

// ── sessions.window ─────────────────────────────────────────────────

const DEFAULT_PER_PROJECT = 20;

/** Running, or blocked on the user, its lead or a waitpoint — the states the rail must show. */
async function liveTest(deps: UiServiceDeps, records: Session[]): Promise<(s: Session) => boolean> {
  const waitingOn = await waitingOnFor(deps, records);
  return (s) => deps.runningExecutions.sessionState(s.sessionId).running
    || deps.getPendingAskUser(s.channel)?.blocking === true
    || !!deps.getPendingPlan(s.channel)
    || (waitingOn.get(s.sessionId) ?? 0) > 0;
}

function toCandidate(s: Session, live: (s: Session) => boolean): WindowCandidate {
  return {
    sessionId: s.sessionId, projectId: s.projectId, teamLeadId: s.teamLeadId ?? null, starred: s.starred ?? false,
    lastUsedAt: s.lastUsedAt, createdAt: s.createdAt, unread: isUnread(s), live: live(s),
  };
}

/** With `projectId`, one project's page: its direct sessions only. */
export async function handleSessionsWindow(deps: UiServiceDeps, params: QueryParams<'sessions.window'>): Promise<SessionWindow> {
  const direct = await deps.sessionStore.listByOrigin('direct', params.projectId);
  const live = await liveTest(deps, direct);
  const { ids, counts } = selectSessionWindow(direct.map(s => toCandidate(s, live)), {
    perProject: params.perProject ?? DEFAULT_PER_PROJECT,
    fullProjects: new Set(params.fullProjects ?? []),
    include: new Set(params.include ?? []),
    depth: params.depth,
  });
  const scheduled = params.projectId ? [] : await deps.sessionStore.listByOrigin('scheduled');
  const rows = await buildSessionInfos(deps, [...direct.filter(s => ids.has(s.sessionId)), ...scheduled]);
  return {
    direct: rows.filter(r => r.origin === 'direct'),
    scheduled: rows.filter(r => r.origin === 'scheduled'),
    counts,
  };
}

// ── sessions.get ────────────────────────────────────────────────────

export async function handleSessionsGet(deps: UiServiceDeps, params: QueryParams<'sessions.get'>): Promise<SessionInfo | null> {
  const record = await deps.sessionStore.getById(params.sessionId);
  if (!record) return null;
  const [info] = await buildSessionInfos(deps, [record]);
  return info;
}

// ── sessions.search ─────────────────────────────────────────────────

const DEFAULT_SEARCH_LIMIT = 50;

async function searchCandidates(deps: UiServiceDeps, origin: QueryParams<'sessions.search'>['origin']): Promise<Session[]> {
  if (origin) return deps.sessionStore.listByOrigin(origin);
  const all = await listAll(deps);
  return all.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

/** Title (label, else first message) or id prefix, case-insensitive, most recent first; a hit
 *  worker brings its lead so the rail can nest it. */
export async function handleSessionsSearch(deps: UiServiceDeps, params: QueryParams<'sessions.search'>): Promise<SessionInfo[]> {
  const candidates = await searchCandidates(deps, params.origin);
  await primeDerivedLabels(deps, candidates);
  const query = params.query.trim().toLowerCase();
  const matches = (s: Session): boolean =>
    s.sessionId.startsWith(query) || (titleOf(deps, s) ?? '').toLowerCase().includes(query);
  const hits = candidates.filter(matches).slice(0, params.limit ?? DEFAULT_SEARCH_LIMIT);
  const hitIds = new Set(hits.map(s => s.sessionId));
  const leads = candidates.filter(s => !hitIds.has(s.sessionId) && hits.some(h => h.teamLeadId === s.sessionId));
  return buildSessionInfos(deps, [...hits, ...leads]);
}
