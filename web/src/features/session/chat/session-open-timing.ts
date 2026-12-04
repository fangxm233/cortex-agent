import type { SessionTranscript } from '@cortex-agent/ui-contract';
import { transcriptFetchMs } from '@/features/session/transcript/transcript-fetch-log';

// How long opening a session takes: from the chat switching to it until its transcript rows are on
// screen (the frame after they commit). Each open is reported once to the server log
// (`perf.sessionOpen`) with what it was made of — the transcript request, main-thread long tasks
// and the row count — so a slow one can be taken apart afterwards.

export interface OpenSpan {
  sessionId: string;
  start: number;
  /** A transcript was already cached when the chat switched to the session. */
  cached: boolean;
  /** The page was visible at the start: a background tab's frames are held back and would skew it. */
  visible: boolean;
  settled: boolean;
}

export interface SessionOpenReport {
  sessionId: string;
  totalMs: number;
  /** Absent when no transcript request ran inside the span. */
  transcriptMs?: number;
  cached: boolean;
  rows: number;
  /** Absent where the platform does not report long tasks. */
  longTaskMs?: number;
}

/** The schema's ceiling: an open still unfinished after ten minutes is not a measurement. */
const MAX_MS = 600_000;

export function openSpan(sessionId: string, cached: boolean, visible: boolean, start: number): OpenSpan {
  return { sessionId, start, cached, visible, settled: false };
}

export function transcriptRows(transcript: SessionTranscript): number {
  return transcript.turns.reduce((sum, turn) => sum + turn.messages.length, 0);
}

export function sessionOpenReport(
  span: OpenSpan,
  end: number,
  transcript: SessionTranscript,
  longTaskMs: number | null,
): SessionOpenReport | null {
  const totalMs = end - span.start;
  if (totalMs < 0 || totalMs > MAX_MS) return null;
  const transcriptMs = transcriptFetchMs(span.sessionId, span.start, end);
  return {
    sessionId: span.sessionId,
    totalMs: Math.round(totalMs),
    ...(transcriptMs === null ? {} : { transcriptMs: clampMs(transcriptMs) }),
    cached: span.cached,
    rows: transcriptRows(transcript),
    ...(longTaskMs === null ? {} : { longTaskMs: clampMs(longTaskMs) }),
  };
}

function clampMs(ms: number): number {
  return Math.min(MAX_MS, Math.round(ms));
}

// ── Long tasks ──────────────────────────────────────────────────────
// Recorded from the first open on, where the platform reports them (Chromium; not WebKit).

const LONG_TASK_KEEP_MS = 120_000;
let observer: PerformanceObserver | null | undefined;
let tasks: Array<{ start: number; end: number }> = [];

function keep(entries: PerformanceEntryList): void {
  for (const e of entries) tasks.push({ start: e.startTime, end: e.startTime + e.duration });
  const cutoff = performance.now() - LONG_TASK_KEEP_MS;
  tasks = tasks.filter((t) => t.end >= cutoff);
}

export function watchLongTasks(): void {
  if (observer !== undefined) return;
  observer = null;
  if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes('longtask')) return;
  observer = new PerformanceObserver((list) => keep(list.getEntries()));
  observer.observe({ type: 'longtask' });
}

/** Long-task time inside [from, to]; null where long tasks are not reported. */
export function longTaskMsBetween(from: number, to: number): number | null {
  if (!observer) return null;
  keep(observer.takeRecords());
  return tasks.reduce((sum, t) => sum + Math.max(0, Math.min(to, t.end) - Math.max(from, t.start)), 0);
}
