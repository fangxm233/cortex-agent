import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '@cortex-agent/ui-contract';
import {
  addToWindow, partialProjectCounts, patchWindowRow, projectDepth, reconcileWindow, removeFromWindow,
  SESSION_WINDOW_PER_PROJECT, type SessionWindowCache,
} from './session-window-cache';

function row(sessionId: string, projectId = 'p', origin: SessionInfo['origin'] = 'direct'): SessionInfo {
  return { sessionId, projectId, origin, label: sessionId } as SessionInfo;
}

function cache(extra: Partial<SessionWindowCache> = {}): SessionWindowCache {
  return { direct: [row('a'), row('b')], scheduled: [row('r', 'p', 'scheduled')], counts: { p: { own: 9, ownTop: 7 } },
    fullProjects: [], include: [], depth: {}, complete: false, ...extra };
}

const ids = (rows: SessionInfo[]) => rows.map((s) => s.sessionId);

describe('session window cache', () => {
  it('adds rows by origin, replaces known ones and widens the ask', () => {
    const next = addToWindow(cache(), [row('a'), row('c', 'q'), row('r2', 'p', 'scheduled'), row('t', 'p', 'thread')],
      { fullProjects: ['q'], include: ['c'] });
    expect(ids(next.direct)).toEqual(['a', 'b', 'c']);
    expect(ids(next.scheduled)).toEqual(['r', 'r2']);
    expect(next.fullProjects).toEqual(['q']);
    expect(next.include).toEqual(['c']);
  });

  it('keeps the most recently opened sessions first and caps them', () => {
    let next = cache();
    for (let i = 0; i < 25; i++) next = addToWindow(next, [], { include: [`s${i}`] });
    expect(next.include).toHaveLength(20);
    expect(next.include[0]).toBe('s24');
  });

  it('carries over what the cache took on while a refresh was in flight', () => {
    const fresh = cache({ direct: [row('a')] });
    const latest = addToWindow(cache(), [row('old'), row('z1', 'z'), row('z2', 'z')], { include: ['old'], fullProjects: ['z'] });
    const merged = reconcileWindow(fresh, latest);
    expect(ids(merged.direct)).toEqual(['a', 'old', 'z1', 'z2']);
    expect(merged.include).toEqual(['old']);
    expect(merged.fullProjects).toEqual(['z']);
    expect(reconcileWindow(fresh, cache())).toBe(fresh);
  });

  it('keeps the deeper page of each project and carries it over a refresh', () => {
    expect(projectDepth(cache(), 'p')).toBe(SESSION_WINDOW_PER_PROJECT);
    const paged = addToWindow(cache(), [row('c'), row('d')], { depth: { p: 40 } });
    expect(projectDepth(paged, 'p')).toBe(40);
    expect(addToWindow(paged, [], { depth: { p: 20 } }).depth).toEqual({ p: 40 });
    const merged = reconcileWindow(cache({ direct: [row('a')] }), paged);
    expect(ids(merged.direct)).toEqual(['a', 'b', 'c', 'd']);
    expect(merged.depth).toEqual({ p: 40 });
  });

  it('patches one row and removes rows, leaving untouched arrays as they were', () => {
    const before = cache();
    const patched = patchWindowRow(before, 'a', (s) => ({ ...s, label: 'A' }));
    expect(patched.direct[0].label).toBe('A');
    expect(patched.scheduled).toBe(before.scheduled);
    expect(patchWindowRow(before, 'missing', (s) => s)).toBe(before);
    expect(ids(removeFromWindow(before, new Set(['b', 'r'])).direct)).toEqual(['a']);
  });

  it('reports counts only for projects held in part', () => {
    expect(partialProjectCounts(cache(), 'p')).toEqual({ own: 9, ownTop: 7 });
    expect(partialProjectCounts(cache({ fullProjects: ['p'] }), 'p')).toBeNull();
    expect(partialProjectCounts(cache({ complete: true }), 'p')).toBeNull();
    expect(partialProjectCounts(undefined, 'p')).toBeNull();
  });
});
