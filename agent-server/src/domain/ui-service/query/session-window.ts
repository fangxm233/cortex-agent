// Which direct sessions `sessions.window` sends. The rail shows each project's first sessions
// (unread first, then most recent; a lead's workers nest under it) and offers the rest behind a
// "show all"; everything that needs the user's eye has to be on screen however old it is. So the
// window is: each project's first `perProject` rows (or its own `depth`, for a project the reader
// scrolled further into) — counted with and without worker nesting, since
// team mode decides which the client uses — plus every starred, unread or live session, the
// sessions the client names, whole projects the client has expanded, and the team around all of
// them: a worker's lead and a lead's workers, so nesting and the lead's roll-up stay correct.

export interface WindowCandidate {
  sessionId: string;
  projectId: string;
  teamLeadId?: string | null;
  starred?: boolean;
  lastUsedAt: string;
  createdAt: string;
  unread: boolean;
  /** Running, or blocked on the user, its lead or a waitpoint. */
  live: boolean;
}

export interface WindowRequest {
  perProject: number;
  /** Projects sent whole. */
  fullProjects: ReadonlySet<string>;
  /** Sessions sent whatever their age. */
  include: ReadonlySet<string>;
  /** Rows per project overriding `perProject`. */
  depth?: Readonly<Record<string, number>>;
}

/** Over ALL of a project's direct sessions, not just the ones sent. `own` leaves out starred
 *  sessions (the rail lists them apart); `ownTop` also leaves out workers nested under their lead. */
export interface SessionWindowCounts {
  own: number;
  ownTop: number;
}

export interface SelectedWindow {
  ids: Set<string>;
  counts: Record<string, SessionWindowCounts>;
}

function effectiveMs(s: WindowCandidate): number {
  const t = Date.parse(s.lastUsedAt || s.createdAt);
  return Number.isNaN(t) ? 0 : t;
}

/** The rail folder's order. */
function railOrder(rows: WindowCandidate[]): WindowCandidate[] {
  return [...rows].sort((a, b) => Number(b.unread) - Number(a.unread) || effectiveMs(b) - effectiveMs(a));
}

/** Workers that nest under a lead in the same list: the lead is there and is not nested itself. */
function nestedIds(own: WindowCandidate[]): Set<string> {
  const ids = new Set(own.map((s) => s.sessionId));
  const leadOf = (s: WindowCandidate): string | null =>
    s.teamLeadId && s.teamLeadId !== s.sessionId && ids.has(s.teamLeadId) ? s.teamLeadId : null;
  const roots = new Set(own.filter((s) => leadOf(s) === null).map((s) => s.sessionId));
  return new Set(own.filter((s) => roots.has(leadOf(s) ?? '')).map((s) => s.sessionId));
}

function projectWindow(rows: WindowCandidate[], perProject: number, full: boolean): { picked: WindowCandidate[]; counts: SessionWindowCounts } {
  const own = rows.filter((s) => !s.starred);
  const nested = nestedIds(own);
  const top = own.filter((s) => !nested.has(s.sessionId));
  const counts = { own: own.length, ownTop: top.length };
  if (full) return { picked: rows, counts };
  return { picked: [...railOrder(top).slice(0, perProject), ...railOrder(own).slice(0, perProject)], counts };
}

function groupByProject(rows: WindowCandidate[]): Map<string, WindowCandidate[]> {
  const map = new Map<string, WindowCandidate[]>();
  for (const s of rows) {
    const list = map.get(s.projectId);
    if (list) list.push(s);
    else map.set(s.projectId, [s]);
  }
  return map;
}

/** A worker's lead, then every worker of a lead that is in. One level: the rail nests one deep. */
function addTeams(direct: WindowCandidate[], ids: Set<string>): void {
  const byId = new Map(direct.map((s) => [s.sessionId, s]));
  for (const id of [...ids]) {
    const lead = byId.get(id)?.teamLeadId;
    if (lead && byId.has(lead)) ids.add(lead);
  }
  for (const s of direct) {
    if (s.teamLeadId && ids.has(s.teamLeadId)) ids.add(s.sessionId);
  }
}

export function selectSessionWindow(direct: WindowCandidate[], request: WindowRequest): SelectedWindow {
  const ids = new Set<string>();
  const counts: Record<string, SessionWindowCounts> = {};
  for (const [projectId, rows] of groupByProject(direct)) {
    const rowsWanted = request.depth?.[projectId] ?? request.perProject;
    const window = projectWindow(rows, rowsWanted, request.fullProjects.has(projectId));
    counts[projectId] = window.counts;
    for (const s of window.picked) ids.add(s.sessionId);
  }
  for (const s of direct) {
    if (s.starred || s.unread || s.live || request.include.has(s.sessionId)) ids.add(s.sessionId);
  }
  addTeams(direct, ids);
  return { ids, counts };
}
