import type { AttachmentMeta } from '@/features/attachments/types';
import type { ChatRow } from './transcript-vm';
import { splitQuote } from './message-quote';
import { splitSessionRefs } from '@/features/session/composer/session-ref';

/** How much of a line the preview card can show before it is cut with an ellipsis. */
const TITLE_MAX = 88;
const BODY_MAX = 96;
/** Lines under the title. Three is what fits the card without it becoming a second transcript. */
const BODY_LINES = 3;

/** Tick geometry. The step IS the button height, so ticks always fill the rail evenly. The ceiling
 *  is what a short session gets: loose enough that neighbouring ticks read as separate marks rather
 *  than one hatched block, tight enough that a dozen prompts still scan as a single column. */
const STEP_MIN = 4;
const STEP_MAX = 14;

export interface NavMarkAttachment {
  name: string;
  type: AttachmentMeta['type'];
}

export interface NavMark {
  /** Index into the ChatRow[] this mark points at — also the row's `data-chat-anchor`. */
  row: number;
  /** The message's first line, drawn as the preview card's heading. */
  title: string;
  /** The next few lines, drawn under the heading and fading out. */
  body: string[];
  /** True → the message carries more text than the preview shows. */
  truncated: boolean;
  attachments: NavMarkAttachment[];
  /** Written to the backend but not yet read by the model. */
  pending: boolean;
}

function clip(line: string, max: number): { text: string; cut: boolean } {
  if (line.length <= max) return { text: line, cut: false };
  return { text: `${line.slice(0, max).trimEnd()}…`, cut: true };
}

/** A prompt's non-blank lines. A quoted reply is the agent's words, so the mark previews what the
 *  human wrote under it; referenced conversations show by title, and only when nothing else was
 *  written. */
function promptLines(text: string): string[] {
  const { quote, body } = splitQuote(text);
  const { body: written, refs } = splitSessionRefs(quote && body ? body : text);
  const lines = written.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  return lines.length > 0 ? lines : refs.map((ref) => ref.title);
}

/** One mark per user message. Non-user rows carry no navigable identity: a reply is found by the
 *  prompt that caused it, which is also how the transcript is read. */
export function buildNavMarks(rows: ChatRow[]): NavMark[] {
  const marks: NavMark[] = [];
  rows.forEach((row, index) => {
    // A system-authored turn is not a prompt: the rail indexes what the HUMAN asked for, and a
    // tick for a resume signal or a task callback would make the conversation look longer than it
    // is and jump the reader to a row they never wrote.
    if (row.kind !== 'user' || row.systemOrigin) return;
    const attachments: NavMarkAttachment[] = (row.attachments ?? []).map((a) => ({ name: a.name, type: a.type }));
    const lines = promptLines(row.text);
    const first = lines[0] ?? attachments[0]?.name ?? '';
    const head = clip(first, TITLE_MAX);
    const body: string[] = [];
    let cut = head.cut;
    for (const line of lines.slice(1, 1 + BODY_LINES)) {
      const shown = clip(line, BODY_MAX);
      cut = cut || shown.cut;
      body.push(shown.text);
    }
    marks.push({
      row: index,
      title: head.text,
      body,
      truncated: cut || lines.length > 1 + BODY_LINES,
      attachments,
      pending: !!row.pending,
    });
  });
  return marks;
}

/** Every turn the viewport is showing, in row order. A turn runs from its own prompt down to the
 *  next one, so a screen filled entirely with one reply still marks that reply's prompt — and a
 *  screen straddling two turns marks both. `tops` are the marks' offsets from the scroll viewport's
 *  top edge, in row order; anything the viewport overlaps at all counts, head or tail. */
export function visibleNavRows(tops: { row: number; top: number }[], viewportHeight: number): number[] {
  const rows: number[] = [];
  tops.forEach((t, i) => {
    const next = tops[i + 1];
    const end = next ? next.top : Number.POSITIVE_INFINITY;
    if (t.top < viewportHeight && end > 0) rows.push(t.row);
  });
  return rows;
}

/** True when two visible-row sets are the same, so scrolling only re-renders the rail when the set
 *  it draws actually changed. */
export function sameNavRows(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((row, i) => row === b[i]);
}

/** How much a tick grows for a cursor `distance` px away from it — 1 under the cursor, easing to 0
 *  at the radius. The cosine keeps both ends flat, so the row of ticks swells and settles instead
 *  of snapping as the pointer travels down the rail. */
export function magnify(distance: number, radius: number): number {
  const d = Math.abs(distance);
  if (d >= radius || radius <= 0) return 0;
  return (1 + Math.cos((Math.PI * d) / radius)) / 2;
}

/** Vertical step per tick, so a short session gets comfortable spacing and a long one compresses to
 *  stay inside the pane. Below the floor the rail scrolls internally instead of shrinking further. */
export function railStep(count: number, available: number): number {
  if (count <= 0) return STEP_MAX;
  const fit = Math.floor(available / count);
  return Math.max(STEP_MIN, Math.min(STEP_MAX, fit));
}
