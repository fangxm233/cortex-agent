import { useEffect, useRef } from 'react';
import type { SessionTranscript } from '@cortex-agent/ui-contract';
import { useTRPCClient } from '@/lib/trpc';
import { longTaskMsBetween, openSpan, sessionOpenReport, watchLongTasks, type OpenSpan } from './session-open-timing';

/** A page that paints frames; elsewhere (a test renderer) nothing is timed. */
const MEASURABLE = typeof document !== 'undefined' && typeof requestAnimationFrame === 'function';

/** After the frame that follows the current commit has been painted. */
function afterPaint(run: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const frame = requestAnimationFrame(() => { timer = setTimeout(run, 0); });
  return () => {
    cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
  };
}

/**
 * Time each open of a session in the chat and report it (see session-open-timing.ts). The span
 * starts in the render that switches the chat to the session, so it covers the request and the
 * rendering; it is dropped when the transcript fails, the page is hidden, or the chat moves on
 * before the rows are painted.
 */
export function useSessionOpenTiming(sessionId: string, transcript: SessionTranscript | undefined, failed: boolean): void {
  const client = useTRPCClient();
  const span = useRef<OpenSpan | null>(null);
  if (MEASURABLE && sessionId && span.current?.sessionId !== sessionId) {
    watchLongTasks();
    span.current = openSpan(sessionId, transcript !== undefined, document.visibilityState === 'visible', performance.now());
  }
  const ready = !!sessionId && transcript?.sessionId === sessionId;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;

  useEffect(() => {
    const open = span.current;
    if (!open || open.sessionId !== sessionId || open.settled) return;
    if (!ready) {
      if (failed) open.settled = true;
      return;
    }
    if (!open.visible) {
      open.settled = true;
      return;
    }
    return afterPaint(() => {
      open.settled = true;
      const shown = transcriptRef.current;
      if (document.visibilityState !== 'visible' || !shown) return;
      const end = performance.now();
      const report = sessionOpenReport(open, end, shown, longTaskMsBetween(open.start, end));
      if (report) void client.perf.sessionOpen.mutate(report).catch(() => {});
    });
  }, [sessionId, ready, failed, client]);
}
