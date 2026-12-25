import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

// A long session is opened at its latest message, so mounting the whole transcript up front pays
// for hundreds of rows nobody is looking at — and every live update re-renders all of them. The
// window mounts only the tail and grows toward the top as the reader scrolls there. Rows keep their
// index into the loaded rows (nav anchors, edit targets) and their key, so growing the window never
// remounts a row — nor does an older page loading above it.

/** Rows mounted when a session opens — several screens even when every row is a one-line tool row. */
export const WINDOW_TAIL_ROWS = 40;
/** Rows added each time the reader nears the top of what is mounted. */
export const WINDOW_STEP_ROWS = 40;
/** Distance (px) from the top of the scroll box at which the next chunk is mounted. */
export const WINDOW_LOAD_MARGIN_PX = 600;

/** First mounted row. A pinned start never passes the tail: the rows can shrink under it (a rewind). */
export function windowStart(total: number, pinned: number | null): number {
  const tail = Math.max(0, total - WINDOW_TAIL_ROWS);
  return pinned === null ? tail : Math.min(pinned, tail);
}

/** Start that mounts `row` with a chunk of context above it. */
function startRevealing(row: number): number {
  return Math.max(0, row - WINDOW_STEP_ROWS);
}

interface ScrollAnchor {
  scrollTop: number;
  scrollHeight: number;
}

/** Where the window starts, and the keys of the rows it started with — what it follows when older
 *  rows land above them. */
interface Pin {
  stream?: string;
  start: number;
  firstKeys: string[];
}

/** Rows whose keys the window follows: one row that vanishes (a card that merged with older
 *  updates) still leaves the next to follow. */
const FOLLOWED_ROWS = 3;

export interface TranscriptWindow {
  /** Index of the first mounted row. */
  start: number;
  /** Call from the scroll box's scroll handler. */
  onScroll: () => void;
  /** Mount everything from `row` on; `then` runs once it is in the DOM. */
  reveal: (row: number, then?: () => void) => void;
}

/** Rows mounted above the viewport push the content down; shift the offset by the height they
 *  added so the reader stays on the same line. */
function restoreAnchor(el: HTMLElement | null, anchor: ScrollAnchor | null): void {
  if (el && anchor) el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
}

/** Mounted rows that do not fill the box leave nothing to scroll, so the top can never be reached. */
function underfilled(el: HTMLElement | null, start: number): boolean {
  return !!el && start > 0 && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight;
}

/** Within this many px of the bottom the reader is at the latest message (the pin's slack). */
const AT_BOTTOM_PX = 40;

function atBottom(el: HTMLElement | null): boolean {
  return !!el && el.clientHeight > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_PX;
}

function nearTop(el: HTMLElement | null, start: number): boolean {
  return !!el && start > 0 && el.scrollTop < WINDOW_LOAD_MARGIN_PX;
}

/** Everything is mounted and the reader is at the top — or the rows do not even fill the box. */
function atTop(el: HTMLElement | null): boolean {
  return !!el && (el.scrollTop < WINDOW_LOAD_MARGIN_PX || (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight));
}

function keysFrom(keyAt: ((index: number) => string) | undefined, start: number, total: number): string[] {
  if (!keyAt) return [];
  const keys: string[] = [];
  for (let i = start; i < Math.min(total, start + FOLLOWED_ROWS); i++) keys.push(keyAt(i));
  return keys;
}

/** The pinned start, moved down by however many rows landed above it. Rows only ever land above,
 *  so a followed row is looked for at or after where it was. */
function followedStart(pin: Pin, keyAt: ((index: number) => string) | undefined, total: number): number {
  if (!keyAt || pin.firstKeys.length === 0) return pin.start;
  if (pin.start < total && keyAt(pin.start) === pin.firstKeys[0]) return pin.start;
  for (let i = pin.start; i < total; i++) {
    const offset = pin.firstKeys.indexOf(keyAt(i));
    if (offset >= 0) return Math.max(0, i - offset);
  }
  return pin.start;
}

/**
 * `settled` is false while the transcript is still loading: until then the window follows the tail
 * of whatever rows exist (a live row can land before the history does), and only once the history
 * is in does the start stop moving, so rows appended while the reader is scrolled up never shift
 * what they are looking at.
 *
 * With `keyAt` the window follows its first rows by identity, so a page of older history put in
 * front of them leaves the mounted rows as they are. `onLoadOlder` is asked for that page once the
 * window holds every loaded row and the reader is at the top (`hasMore`).
 */
export function useTranscriptWindow({ total, streamKey, settled, scrollRef, keyAt, hasMore = false, onLoadOlder }: {
  total: number;
  streamKey?: string;
  settled: boolean;
  scrollRef: RefObject<HTMLElement>;
  keyAt?: (index: number) => string;
  hasMore?: boolean;
  onLoadOlder?: () => void;
}): TranscriptWindow {
  const [pin, setPin] = useState<Pin | null>(null);
  const current = pin && pin.stream === streamKey ? pin : null;
  const pinned = current ? followedStart(current, keyAt, total) : null;
  const start = windowStart(total, pinned);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const afterRef = useRef<(() => void) | null>(null);

  const pinAt = (next: number): Pin => ({ stream: streamKey, start: next, firstKeys: keysFrom(keyAt, next, total) });
  const moveTo = (next: number): void => {
    const el = scrollRef.current;
    if (el) anchorRef.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
    setPin(pinAt(next));
  };
  const growUp = (): void => moveTo(Math.max(0, start - WINDOW_STEP_ROWS));
  const loadOlder = (): void => {
    if (settled && hasMore && start === 0 && atTop(scrollRef.current)) onLoadOlder?.();
  };

  useLayoutEffect(() => {
    if (settled && total > 0 && pinned === null) setPin(pinAt(start));
  }, [settled, total, pinned, streamKey, start]);

  useLayoutEffect(() => {
    restoreAnchor(scrollRef.current, anchorRef.current);
    anchorRef.current = null;
    const then = afterRef.current;
    afterRef.current = null;
    then?.();
    if (underfilled(scrollRef.current, start)) growUp();
  }, [start]);

  // Older rows landed above the window: it now starts further down, and a reader at the top keeps
  // going. After the effect above, which would otherwise take the anchor set here for its own.
  useLayoutEffect(() => {
    if (!current || pinned === null || pinned === current.start) return;
    if (nearTop(scrollRef.current, pinned)) moveTo(Math.max(0, pinned - WINDOW_STEP_ROWS));
    else setPin(pinAt(pinned));
  }, [current, pinned]);

  useLayoutEffect(loadOlder, [settled, hasMore, start, total]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    // Back at the latest message after reading far up: let go of the rows mounted on the way, so a
    // long read does not leave hundreds of rows re-rendering with every live update. At least a
    // more than one chunk beyond the tail must be mounted, so a small scroll up and back does not churn.
    if (atBottom(el) && start + WINDOW_STEP_ROWS < windowStart(total, null)) {
      setPin(null);
      return;
    }
    if (nearTop(el, start)) growUp();
    else loadOlder();
  };
  const reveal = (row: number, then?: () => void): void => {
    if (row >= start) return then?.();
    afterRef.current = then ?? null;
    moveTo(startRevealing(row));
  };
  return { start, onScroll, reveal };
}
