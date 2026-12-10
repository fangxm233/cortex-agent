import { useCallback, useEffect, useRef, useState, type DependencyList, type RefObject } from 'react';
import { useFrame } from './useFrame';
import type { StickToBottom } from './useStickToBottom';

// The way back to the latest message once the reader has scrolled up to read older ones. It is
// only offered past half a screen: a nudge of the wheel near the bottom should not flash a button.

/** Shown once the bottom is more than this share of the view's height away. */
const SHOW_SCREENS = 0.5;

export interface BottomJump {
  /** The reader is far enough above the latest message to want the button. */
  shown: boolean;
  /** Part of the scroller's onScroll. */
  onScroll: () => void;
  jump: () => void;
}

export function useBottomJump(scrollRef: RefObject<HTMLElement>, stick: StickToBottom, changes: DependencyList): BottomJump {
  const [shown, setShown] = useState(false);
  // The controls are rebuilt every render; the frame reads whichever is current.
  const stickNow = useRef(stick);
  stickNow.current = stick;
  const read = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const away = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShown(!stickNow.current.pinned() && away > el.clientHeight * SHOW_SCREENS);
  }, [scrollRef]);
  const schedule = useFrame(read);
  // Rows landing below a reader who scrolled up push the bottom further away without a scroll.
  // The caller names what its content is drawn from.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(schedule, [schedule, ...changes]);

  const jump = (): void => {
    setShown(false);
    stick.toBottom();
  };
  return { shown, onScroll: schedule, jump };
}
