// When each session's transcript requests ran, so the open-session timing can tell how much of an
// open was the request itself. Times are `performance.now()` milliseconds.

interface FetchSpan { start: number; end: number }

const KEEP_PER_SESSION = 4;
const spans = new Map<string, FetchSpan[]>();

export function recordTranscriptFetch(sessionId: string, start: number, end: number): void {
  const list = [...(spans.get(sessionId) ?? []), { start, end }].slice(-KEEP_PER_SESSION);
  spans.set(sessionId, list);
}

/** How long the first transcript request that ran wholly inside [from, to] took; null when none did. */
export function transcriptFetchMs(sessionId: string, from: number, to: number): number | null {
  const hit = spans.get(sessionId)?.find((s) => s.start >= from && s.end <= to);
  return hit ? hit.end - hit.start : null;
}

/** Test seam. */
export function clearTranscriptFetchLog(): void {
  spans.clear();
}
