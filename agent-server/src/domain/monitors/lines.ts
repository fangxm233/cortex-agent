// Line handling for monitor output: what one read consumes, how undelivered lines stay bounded,
// and what one wake shows. Pure; the service owns the clock and the I/O.

/** A wake shows the first KEEP_HEAD and the last KEEP_TAIL lines of what arrived since the last one. */
export const KEEP_HEAD = 5;
export const KEEP_TAIL = 25;
export const LINE_MAX_CHARS = 300;
export const WAKE_MAX_CHARS = 3000;

const NEWLINE = 0x0a;

export interface TakeLinesOptions {
  /** The read hit its byte cap: more output is waiting. */
  full: boolean;
  /** The command has exited: whatever is left is all there will be. */
  final: boolean;
}

/**
 * The complete lines in one chunk of stdout and how many bytes they used. A trailing partial line
 * is left for the next read, except on the final read, or when a capped chunk has no newline at all
 * (one line longer than the read cap would otherwise never be consumed).
 */
export function takeLines(chunk: Buffer, opts: TakeLinesOptions): { lines: string[]; consumed: number } {
  const lastNewline = chunk.lastIndexOf(NEWLINE);
  const takeAll = opts.final || (opts.full && lastNewline < 0);
  const consumed = takeAll ? chunk.length : lastNewline + 1;
  if (consumed === 0) return { lines: [], consumed: 0 };
  const text = chunk.subarray(0, consumed).toString('utf8');
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  return { lines, consumed };
}

/** Append to the undelivered lines, keeping the first KEEP_HEAD and the last KEEP_TAIL. */
export function bufferLines(
  pending: string[], omitted: number, lines: string[],
): { pending: string[]; omitted: number } {
  const all = [...pending, ...lines];
  const keep = KEEP_HEAD + KEEP_TAIL;
  if (all.length <= keep) return { pending: all, omitted };
  const dropped = all.length - keep;
  return { pending: [...all.slice(0, KEEP_HEAD), ...all.slice(-KEEP_TAIL)], omitted: omitted + dropped };
}

function clip(line: string): string {
  return line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS)}…` : line;
}

/** The lines one wake shows: each clipped, then lines after the head dropped until the budget fits. */
export function fitLines(pending: string[], omitted: number): { shown: string[]; omitted: number } {
  const shown = pending.map(clip);
  let total = shown.reduce((n, line) => n + line.length + 1, 0);
  let dropped = 0;
  while (total > WAKE_MAX_CHARS && shown.length > KEEP_HEAD + 1) {
    const [removed] = shown.splice(KEEP_HEAD, 1);
    total -= removed.length + 1;
    dropped += 1;
  }
  return { shown, omitted: omitted + dropped };
}
