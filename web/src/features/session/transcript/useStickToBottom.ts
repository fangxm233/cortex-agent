import { useEffect, useLayoutEffect, useRef, type DependencyList, type MutableRefObject, type RefObject } from 'react';

/** Within this many px of the bottom the view counts as pinned. */
const PIN_SLACK = 40;
/** How long a jump to the bottom holds the pin while its smooth scroll is still on the way. */
const LAND_MS = 1000;

export interface StickToBottomOptions {
  /** Identity of the stream (the session). A new one always opens at its latest message — the
   *  scroller may outlive a switch, and must not keep the previous one's offset or released pin. */
  streamKey?: string;
  /** What the content is drawn from. After each change a pinned view follows to the bottom; the
   *  list must keep the same length across renders. */
  changes: DependencyList;
  /** After a tap inside the stream, hold auto-scroll this long, so a row the tap expanded is not
   *  scrolled out of view by the next streamed frame. */
  freezeMs?: number;
}

export interface StickToBottom {
  /** Part of the scroller's onScroll: scrolling up releases the pin, back to the bottom re-pins. */
  onScroll: () => void;
  /** A tap inside the stream (no-op without `freezeMs`). */
  freeze: () => void;
  /** Stop following, e.g. before jumping to an earlier message. */
  release: () => void;
  /** Glide back to the latest message and follow it again (the jump-to-bottom button). */
  toBottom: () => void;
  /** Following the latest message right now. */
  pinned: () => boolean;
}

/** Where a reader left a stream: following it, or this far (px) above its bottom. */
interface ReadingPosition {
  pinned: boolean;
  fromBottom: number;
}

/** Positions of the streams visited this page load, by stream key. In memory only: a reload opens
 *  every stream at its latest message again. Bounded so a long-lived tab does not collect them all. */
const positions = new Map<string, ReadingPosition>();
const MAX_POSITIONS = 100;

function remember(key: string | undefined, position: ReadingPosition): void {
  if (!key) return;
  positions.delete(key);
  positions.set(key, position);
  if (positions.size > MAX_POSITIONS) positions.delete(positions.keys().next().value as string);
}

/** Test seam: forget every remembered reading position. */
export function forgetReadingPositions(): void {
  positions.clear();
}

/**
 * Keeps a transcript pinned to its latest message while content streams in, shared by the desktop
 * MessageStream and the mobile chat. Rows changing and the content box GROWING both follow: the
 * streamed reply is revealed character by character, so the block gets taller many times per row
 * change, and without the observer the line being written would slide under the bottom edge and
 * snap back on the next delta. The scroll box SHRINKING follows too: a phone keyboard opening (or a
 * window resize) leaves the content as it was but moves the bottom edge up over the latest lines.
 * The observer writes scrollTop directly — no state, no render.
 *
 * Coming back to a stream the reader had scrolled up in returns to the same place (measured from
 * the bottom, which is where the transcript window is anchored); a stream left pinned opens at its
 * latest message.
 */
export function useStickToBottom(
  scrollRef: RefObject<HTMLElement>,
  contentRef: RefObject<HTMLElement>,
  options: StickToBottomOptions,
): StickToBottom {
  const pinned = useRef(true);
  const frozenUntil = useRef(0);
  const landingUntil = useRef(0);
  const lastTop = useRef(0);
  /** A remembered position still to restore once the stream's rows are in (px from the bottom). */
  const restore = useRef<number | null>(null);
  const follow = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    if (restore.current !== null) {
      if (el.scrollHeight <= el.clientHeight) return;
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - restore.current);
      restore.current = null;
      return;
    }
    if (!pinned.current || Date.now() < frozenUntil.current) return;
    // A jump still gliding down retargets to the new bottom instead of snapping there.
    if (Date.now() < landingUntil.current) glide(el);
    else el.scrollTop = el.scrollHeight;
  };

  // Layout phase, so the previous stream's offset is never painted.
  useLayoutEffect(() => {
    frozenUntil.current = 0;
    landingUntil.current = 0;
    const el = scrollRef.current;
    const saved = options.streamKey ? positions.get(options.streamKey) : undefined;
    restore.current = null;
    if (el && saved && !saved.pinned) {
      pinned.current = false;
      // Rows not in yet (nothing to scroll): restore once they land.
      if (el.scrollHeight <= el.clientHeight) restore.current = saved.fromBottom;
      else el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - saved.fromBottom);
    } else {
      pinned.current = true;
      if (el) el.scrollTop = el.scrollHeight;
    }
    lastTop.current = el?.scrollTop ?? 0;
  }, [options.streamKey, scrollRef]);

  // The caller names what its content is drawn from.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(follow, options.changes);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(follow);
    observer.observe(content);
    // The scroll box itself: a keyboard or a resize shrinking it must not hide the latest lines.
    const box = scrollRef.current;
    if (box) observer.observe(box);
    return () => observer.disconnect();
    // `follow` reads refs only, so the first one stays current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, scrollRef]);

  const keyRef = useRef(options.streamKey);
  keyRef.current = options.streamKey;
  const save = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    remember(keyRef.current, {
      pinned: pinned.current,
      fromBottom: Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop),
    });
  };

  return controls(scrollRef, { pinned, frozenUntil, landingUntil, lastTop, restore }, options.freezeMs, save);
}

/** Smooth where the platform scrolls smoothly; true when it did. */
function glide(el: HTMLElement): boolean {
  if (typeof el.scrollTo !== 'function') return false;
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  return true;
}

interface PinState {
  pinned: MutableRefObject<boolean>;
  frozenUntil: MutableRefObject<number>;
  /** A jump to the bottom is gliding down until then. */
  landingUntil: MutableRefObject<number>;
  /** scrollTop at the last scroll event: the glide only ever moves down. */
  lastTop: MutableRefObject<number>;
  /** A reading position waiting for the rows to land. */
  restore: MutableRefObject<number | null>;
}

function controls(
  scrollRef: RefObject<HTMLElement>, s: PinState, freezeMs: number | undefined, save: () => void,
): StickToBottom {
  return {
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_SLACK;
      const up = el.scrollTop < s.lastTop.current - 1;
      s.lastTop.current = el.scrollTop;
      // The glide's own frames are still far from the bottom: they must not release the pin. A
      // scroll back up is the reader taking over, which ends the glide at once.
      if (Date.now() < s.landingUntil.current && !up) {
        if (near) s.landingUntil.current = 0;
        return;
      }
      s.landingUntil.current = 0;
      s.pinned.current = near;
      save();
    },
    freeze: () => {
      if (freezeMs) s.frozenUntil.current = Date.now() + freezeMs;
    },
    release: () => {
      s.restore.current = null;
      s.pinned.current = false;
      s.landingUntil.current = 0;
      save();
    },
    toBottom: () => {
      const el = scrollRef.current;
      s.pinned.current = true;
      s.frozenUntil.current = 0;
      s.restore.current = null;
      save();
      if (!el) return;
      s.lastTop.current = el.scrollTop;
      s.landingUntil.current = Date.now() + LAND_MS;
      if (!glide(el)) {
        s.landingUntil.current = 0;
        el.scrollTop = el.scrollHeight;
      }
    },
    pinned: () => s.pinned.current,
  };
}
