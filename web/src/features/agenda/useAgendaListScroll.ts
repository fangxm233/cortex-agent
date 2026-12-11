import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { monthAtScroll, monthKey, monthOfKey, type ListJump, type TimelineMonth } from './agenda-vm';
import type { AgendaController } from './useAgendaController';

// The continuous list's scrolling, over the DOM the list renders:
//   [data-agenda-month="YYYY-MM"]       a month's section, its sticky [data-agenda-separator] first
//   [data-agenda-section="YYYY-MM-DD"]  a day's group
//   [data-agenda-today]                 the overdue bar and today's group: the list's home
//   [data-agenda-anchor]                the blocks the scroll position holds on to
// It makes the jumps navigation asks for once their month has loaded, keeps the rows in view still
// while months load above them, grows the span near either end (sentinels watched by an
// IntersectionObserver), and tells the controller which month is at the top.

/** How close to an end the list loads more months. */
const NEAR_EDGE_PX = 600;

/** A block in view and where it sat, with its month's section as a fallback for when the block goes
 *  (a month's loading line gives way to its days). */
interface Anchor {
  key: string;
  top: number;
  month: string;
  monthTop: number;
}

interface ScrollState {
  seq: number;
  /** A jump not made yet: its month is still loading, or the list is too short to scroll that far. */
  pending: ListJump | null;
  anchor: Anchor | null;
  /** Where the list last scrolled itself; a scroll elsewhere is the reader's and cancels a pending jump. */
  expected: number | null;
  month: string | null;
}

export interface AgendaListScroll {
  scrollerRef: RefObject<HTMLDivElement>;
  beforeRef: RefObject<HTMLDivElement>;
  afterRef: RefObject<HTMLDivElement>;
  onScroll: () => void;
}

/** An element's offset from the top of the scrolled content. */
function offsetIn(scroller: HTMLElement, el: Element): number {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** The first anchoring block still in view: whatever changes above it, it stays where it is. */
function readAnchor(scroller: HTMLElement): Anchor | null {
  const edge = scroller.getBoundingClientRect().top;
  const el = [...scroller.querySelectorAll('[data-agenda-anchor]')].find((block) => block.getBoundingClientRect().bottom > edge);
  const monthEl = el?.closest('[data-agenda-month]');
  if (!el || !monthEl) return null;
  return {
    key: el.getAttribute('data-agenda-anchor') ?? '', top: offsetIn(scroller, el),
    month: monthEl.getAttribute('data-agenda-month') ?? '', monthTop: offsetIn(scroller, monthEl),
  };
}

/** How far the anchor has moved since it was read. */
function anchorShift(scroller: HTMLElement, anchor: Anchor): number {
  const el = scroller.querySelector(`[data-agenda-anchor="${anchor.key}"]`);
  if (el) return offsetIn(scroller, el) - anchor.top;
  const monthEl = scroller.querySelector(`[data-agenda-month="${anchor.month}"]`);
  return monthEl ? offsetIn(scroller, monthEl) - anchor.monthTop : 0;
}

/** Scrolls by however far the anchor moved, so months loading above do not push the rows away. */
function keepAnchor(scroller: HTMLElement, anchor: Anchor | null): void {
  const delta = anchor ? anchorShift(scroller, anchor) : 0;
  if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
}

function jumpSelectors(jump: ListJump): string[] {
  if (jump.kind === 'today') return ['[data-agenda-today]'];
  if (jump.kind === 'month') return [`[data-agenda-month="${monthKey(jump.month)}"]`];
  return [`[data-agenda-section="${jump.date}"]`, `[data-agenda-month="${jump.date.slice(0, 7)}"]`];
}

/** A month or day jump waits for its month's rows; today's block only renders once they are there. */
function jumpReady(jump: ListJump, months: TimelineMonth[]): boolean {
  if (jump.kind === 'today') return true;
  const key = jump.kind === 'month' ? monthKey(jump.month) : jump.date.slice(0, 7);
  return months.some((m) => m.key === key && m.loaded);
}

/** Where a jump scrolls to; a day lands just under its month's sticky separator. */
function jumpTop(scroller: HTMLElement, jump: ListJump): number | null {
  const el = jumpSelectors(jump).map((selector) => scroller.querySelector(selector)).find(Boolean);
  if (!el) return null;
  const separator = scroller.querySelector<HTMLElement>('[data-agenda-separator]');
  const under = el.hasAttribute('data-agenda-month') ? 0 : separator?.offsetHeight ?? 0;
  return Math.max(0, offsetIn(scroller, el) - under);
}

/** True once the jump is made; false while its month loads or the list cannot scroll that far yet. */
function tryJump(scroller: HTMLElement, jump: ListJump, months: TimelineMonth[]): boolean {
  const top = jumpReady(jump, months) ? jumpTop(scroller, jump) : null;
  if (top == null) return false;
  scroller.scrollTop = top;
  return Math.abs(scroller.scrollTop - top) <= 1;
}

function nearEdge(scroller: HTMLElement, edge: 'before' | 'after'): boolean {
  if (edge === 'before') return scroller.scrollTop < NEAR_EDGE_PX;
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_EDGE_PX;
}

/** Loads more months at an end the reader is near, once that end's month has arrived. Never above
 *  while a jump is pending: the list sits at the top only because it has not jumped yet. */
function growNearEdges(scroller: HTMLElement, state: ScrollState, agenda: AgendaController): void {
  const { months, grow } = agenda.timeline;
  if (!state.pending && months[0]?.loaded && nearEdge(scroller, 'before')) grow('before');
  if (months.at(-1)?.loaded && nearEdge(scroller, 'after')) grow('after');
}

function topMonth(scroller: HTMLElement): string | null {
  const tops = [...scroller.querySelectorAll('[data-agenda-month]')]
    .map((el) => ({ key: el.getAttribute('data-agenda-month') ?? '', top: offsetIn(scroller, el) }));
  return monthAtScroll(tops, scroller.scrollTop);
}

function reportMonth(scroller: HTMLElement, state: ScrollState, follow: AgendaController['followMonth']): void {
  if (state.pending) return;
  const key = topMonth(scroller);
  if (!key || key === state.month) return;
  state.month = key;
  follow(monthOfKey(key));
}

/** After each render: make the pending jump, or hold the anchor; then note where things are. */
function settle(scroller: HTMLElement, state: ScrollState, months: TimelineMonth[]): void {
  if (state.pending) {
    if (tryJump(scroller, state.pending, months)) state.pending = null;
  } else {
    keepAnchor(scroller, state.anchor);
  }
  state.expected = scroller.scrollTop;
  state.anchor = readAnchor(scroller);
}

function useEdgeSentinels(scrollerRef: RefObject<HTMLDivElement>, beforeRef: RefObject<HTMLDivElement>,
  afterRef: RefObject<HTMLDivElement>, onNear: () => void): void {
  useEffect(() => {
    const root = scrollerRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onNear();
    }, { root, rootMargin: `${NEAR_EDGE_PX}px 0px` });
    for (const el of [beforeRef.current, afterRef.current]) if (el) observer.observe(el);
    return () => observer.disconnect();
  }, [scrollerRef, beforeRef, afterRef, onNear]);
}

/** The reader's scrolling, a frame at a time: a scroll the list did not make cancels a pending jump. */
function useScrollHandler(scrollerRef: RefObject<HTMLDivElement>, stateRef: { current: ScrollState },
  follow: AgendaController['followMonth']): () => void {
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  return useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const scroller = scrollerRef.current;
      const s = stateRef.current;
      if (!scroller) return;
      if (s.expected != null && Math.abs(scroller.scrollTop - s.expected) > 2) s.pending = null;
      s.expected = scroller.scrollTop;
      s.anchor = readAnchor(scroller);
      reportMonth(scroller, s, follow);
    });
  }, [scrollerRef, stateRef, follow]);
}

export function useAgendaListScroll(agenda: AgendaController): AgendaListScroll {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const beforeRef = useRef<HTMLDivElement>(null);
  const afterRef = useRef<HTMLDivElement>(null);
  const state = useRef<ScrollState>({ seq: agenda.listRequest.seq, pending: agenda.listRequest.jump, anchor: null, expected: null, month: null });
  const [, wake] = useState(0);
  const onNear = useCallback(() => wake((n) => n + 1), []);
  useEdgeSentinels(scrollerRef, beforeRef, afterRef, onNear);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const s = state.current;
    if (!scroller) return;
    if (agenda.listRequest.seq !== s.seq) Object.assign(s, { seq: agenda.listRequest.seq, pending: agenda.listRequest.jump });
    settle(scroller, s, agenda.timeline.months);
    growNearEdges(scroller, s, agenda);
    reportMonth(scroller, s, agenda.followMonth);
  });
  const onScroll = useScrollHandler(scrollerRef, state, agenda.followMonth);
  return { scrollerRef, beforeRef, afterRef, onScroll };
}
