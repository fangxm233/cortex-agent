import type { SessionInfo, SessionWindow, SessionWindowCounts } from '@cortex-agent/ui-contract';

// The client's copy of the session list is the server's window of it (`sessions.window`): each
// project's first rows plus everything that needs attention. A project the reader expands or scrolls
// further into, or an old session they open, is added to the cached copy AND to what the next refresh
// asks for, so it stays loaded. Pure functions over that cache; the hooks live in useProjectSessions.ts.

export interface SessionWindowCache extends SessionWindow {
  /** Projects loaded whole; asked for again on every refresh. */
  fullProjects: string[];
  /** Sessions kept loaded whatever their age, most recently opened first; asked for again on every refresh. */
  include: string[];
  /** Rows per project for the projects read further into (the phone list's next pages); asked for
   *  again on every refresh. */
  depth: Record<string, number>;
  /** Everything is loaded: a server without `sessions.window` answered with the whole list. */
  complete: boolean;
}

/** What a refresh asks for beyond the default window. */
export type WindowAsk = Pick<SessionWindowCache, 'fullProjects' | 'include' | 'depth'>;

/** Rows per project in the window, and how many more each further page brings. */
export const SESSION_WINDOW_PER_PROJECT = 20;
/** Opened sessions remembered for the next refresh. */
const INCLUDE_CAP = 20;

export function hasSession(cache: SessionWindowCache, sessionId: string): boolean {
  return cache.direct.some((s) => s.sessionId === sessionId) || cache.scheduled.some((s) => s.sessionId === sessionId);
}

export function isProjectLoaded(cache: SessionWindowCache, projectId: string): boolean {
  return cache.complete || cache.fullProjects.includes(projectId);
}

/** Server counts for a project the cache holds only part of; null when it holds all of it. */
export function partialProjectCounts(cache: SessionWindowCache | undefined, projectId: string): SessionWindowCounts | null {
  if (!cache || isProjectLoaded(cache, projectId)) return null;
  return cache.counts[projectId] ?? { own: 0, ownTop: 0 };
}

/** Replace rows by id and append new ones; the same array when nothing is added. */
function upsertRows(rows: SessionInfo[], add: SessionInfo[]): SessionInfo[] {
  if (add.length === 0) return rows;
  const byId = new Map(add.map((s) => [s.sessionId, s]));
  const kept = rows.map((s) => byId.get(s.sessionId) ?? s);
  const known = new Set(rows.map((s) => s.sessionId));
  return [...kept, ...add.filter((s) => !known.has(s.sessionId))];
}

function unionFront(front: string[], rest: string[], cap = Infinity): string[] {
  return [...new Set([...front, ...rest])].slice(0, cap);
}

/** The deeper of the two for each project. */
function deeper(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [id, rows] of Object.entries(b)) out[id] = Math.max(out[id] ?? 0, rows);
  return out;
}

/** Rows the window holds for a project at most: its own depth or the default. */
export function projectDepth(cache: SessionWindowCache, projectId: string): number {
  return cache.depth[projectId] ?? SESSION_WINDOW_PER_PROJECT;
}

/** Merge rows (direct and scheduled; other origins are not part of the window) and widen the ask. */
export function addToWindow(cache: SessionWindowCache, rows: SessionInfo[], ask: Partial<WindowAsk> = {}): SessionWindowCache {
  return {
    ...cache,
    direct: upsertRows(cache.direct, rows.filter((s) => s.origin === 'direct')),
    scheduled: upsertRows(cache.scheduled, rows.filter((s) => s.origin === 'scheduled')),
    fullProjects: unionFront(cache.fullProjects, ask.fullProjects ?? []),
    include: unionFront(ask.include ?? [], cache.include, INCLUDE_CAP),
    depth: deeper(cache.depth, ask.depth ?? {}),
  };
}

/**
 * A refresh answers for what it asked; meanwhile the cache may have taken on more (a project
 * expanded, a session opened). Carry those over so the refresh does not drop them.
 */
export function reconcileWindow(fresh: SessionWindowCache, latest: SessionWindowCache | undefined): SessionWindowCache {
  if (!latest) return fresh;
  const projects = latest.fullProjects.filter((p) => !fresh.fullProjects.includes(p));
  const ids = latest.include.filter((id) => !fresh.include.includes(id));
  const depth = Object.fromEntries(Object.entries(latest.depth).filter(([p, rows]) => rows > (fresh.depth[p] ?? 0)));
  const deepened = Object.keys(depth);
  if (projects.length === 0 && ids.length === 0 && deepened.length === 0) return fresh;
  const carried = [...latest.direct, ...latest.scheduled].filter((s) => !hasSession(fresh, s.sessionId)
    && (projects.includes(s.projectId) || deepened.includes(s.projectId) || ids.includes(s.sessionId)));
  return addToWindow(fresh, carried, { fullProjects: projects, include: ids, depth });
}

/** Apply `patch` to the row of `sessionId`; the same cache when it holds no such row. */
export function patchWindowRow(
  cache: SessionWindowCache,
  sessionId: string,
  patch: (row: SessionInfo) => SessionInfo,
): SessionWindowCache {
  if (!hasSession(cache, sessionId)) return cache;
  const apply = (rows: SessionInfo[]) => (rows.some((s) => s.sessionId === sessionId)
    ? rows.map((s) => (s.sessionId === sessionId ? patch(s) : s))
    : rows);
  return { ...cache, direct: apply(cache.direct), scheduled: apply(cache.scheduled) };
}

export function removeFromWindow(cache: SessionWindowCache, sessionIds: ReadonlySet<string>): SessionWindowCache {
  const keep = (rows: SessionInfo[]) => rows.filter((s) => !sessionIds.has(s.sessionId));
  return { ...cache, direct: keep(cache.direct), scheduled: keep(cache.scheduled) };
}
