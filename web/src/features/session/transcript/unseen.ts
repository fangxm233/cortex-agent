import { chatRowKey, type ChatRow } from './chat-row';
import { layoutTurns, type TurnItem } from './turn-layout';

// Which replies in an open chat the reader has not seen yet, so the stream can offer to jump to
// the earliest one. Two sources feed one set of candidate rows:
// - the replies that landed while the reader was away from the session: the rows the transcript
//   opened with, and the older pages put in front of them later, that were written after the
//   reader's last view (the session list's lastReadAt);
// - the replies that land during this visit while the reader is scrolled up or on another tab.
// A candidate stops counting once it has been on screen. What streamed in while the reader sat at
// the bottom of the chat was watched, so it never becomes a candidate.

/** What the session list knows about the reader's last view. */
export interface ReadMark {
  /** Undefined: a server too old to send it. Null: never viewed. */
  lastReadAt?: string | null;
  origin: string;
}

/** One visit to one session; reset when the stream switches session.
 *
 *  Rows are tracked by identity (`chatRowKey`: the absolute transcript row a message came from), not
 *  by their index into the loaded rows. A long transcript opens on its tail and puts older pages in
 *  front of it as the reader scrolls up, which moves every loaded row down by the size of the page:
 *  an index would then name another reply, and the shifted tail would read as replies that just
 *  arrived. */
export interface Visit {
  key?: string;
  /** Rows written after this moment were not seen: -Infinity for all of them, null for none. */
  boundary: number | null | 'pending';
  /** This visit has fetched the transcript. A reopened session shows its cached transcript first,
   *  and what landed while the reader was away comes with that fetch — so it belongs to the opening
   *  rows, not to what streamed in while they watched. */
  opened: boolean;
  /** Rows already accounted for. An unknown row below the first of them is an arrival; one above
   *  it is older history put in front of the loaded rows. */
  known: Set<string>;
  /** Replies the reader had not loaded when the visit began — the opening rows, then each older
   *  page — still to be judged against the boundary. */
  history: Set<string>;
  candidates: Set<string>;
  seen: Set<string>;
}

export interface VisitInput {
  rows: ChatRow[];
  /** The transcript has been fetched from the server since this visit began. */
  fetched: boolean;
  /** Undefined until the session list has answered. */
  mark?: ReadMark;
  /** Scrolled up from the bottom, or the page is hidden. */
  away: boolean;
}

export interface UnseenTarget {
  /** Index into the rows, where the jump lands. */
  row: number;
  /** Unseen replies from the target on. */
  count: number;
}

export function readBoundary(mark: ReadMark): number | null {
  if (mark.lastReadAt === undefined) return null;
  // A scheduled run nobody has opened is the unread state itself; an untracked session is read.
  if (mark.lastReadAt === null) return mark.origin === 'scheduled' ? -Infinity : null;
  const at = Date.parse(mark.lastReadAt);
  return Number.isNaN(at) ? null : at;
}

export function newVisit(key?: string): Visit {
  return { key, boundary: 'pending', opened: false, known: new Set(), history: new Set(), candidates: new Set(), seen: new Set() };
}

function writtenAfter(row: ChatRow, boundary: number): boolean {
  if (row.kind !== 'assistant') return false;
  return boundary === -Infinity || (!!row.ts && Date.parse(row.ts) > boundary);
}

function firstKnown(v: Visit, keys: string[]): number {
  return keys.findIndex((k) => v.known.has(k));
}

/** Sorts the rows not accounted for yet: older history above the known rows, arrivals below. */
function recordRows(v: Visit, rows: ChatRow[], keys: string[], away: boolean): void {
  const first = v.opened ? firstKnown(v, keys) : -1;
  rows.forEach((row, i) => {
    const k = keys[i];
    if (v.known.has(k)) return;
    v.known.add(k);
    if (row.kind !== 'assistant') return;
    if (!v.opened || (first >= 0 && i < first)) v.history.add(k);
    else if (away) v.candidates.add(k);
  });
}

function judgeHistory(v: Visit, rows: ChatRow[], keys: string[]): void {
  if (v.boundary === 'pending' || v.history.size === 0) return;
  const boundary = v.boundary;
  if (boundary !== null) {
    rows.forEach((row, i) => {
      if (v.history.has(keys[i]) && writtenAfter(row, boundary)) v.candidates.add(keys[i]);
    });
  }
  v.history.clear();
}

/** Folds one render's inputs into the visit. Idempotent for the same input, so it may run in render. */
export function advanceVisit(v: Visit, input: VisitInput): void {
  if (v.boundary === 'pending' && input.mark) v.boundary = readBoundary(input.mark);
  if (!v.opened && !input.fetched) return;
  const keys = input.rows.map((row, i) => chatRowKey(row, i));
  recordRows(v, input.rows, keys, input.away);
  v.opened = true;
  judgeHistory(v, input.rows, keys);
}

/** The candidate reply at `index` that has not been on screen yet: its key, or null. */
export function pendingAt(v: Visit, rows: ChatRow[], index: number): string | null {
  const row = rows[index];
  if (!row) return null;
  const k = chatRowKey(row, index);
  return v.candidates.has(k) && !v.seen.has(k) ? k : null;
}

/** The rows an item puts on screen: its own row, or the rows of a work log that is open. */
function shownIndexes(item: TurnItem, workOpen: boolean): number[] {
  if (item.kind === 'work') return item.live || workOpen ? item.indexes : [];
  return item.role === 'plain' ? [] : [item.index];
}

function shownAssistantRows(item: TurnItem, rows: ChatRow[], workOpen: boolean): number[] {
  return shownIndexes(item, workOpen).filter((i) => rows[i].kind === 'assistant');
}

function pendingRows(v: Visit, rows: ChatRow[]): number[] {
  const pending: number[] = [];
  if (v.candidates.size === v.seen.size && [...v.candidates].every((k) => v.seen.has(k))) return pending;
  rows.forEach((_, i) => {
    if (pendingAt(v, rows, i) !== null) pending.push(i);
  });
  return pending;
}

/** The earliest unseen reply the reader can land on. `workOpen`: settled work logs are kept open. */
export function unseenTarget(v: Visit, rows: ChatRow[], opts: { live: boolean; workOpen: boolean }): UnseenTarget | null {
  const pending = pendingRows(v, rows);
  if (pending.length === 0) return null;
  const shown = new Set(layoutTurns(rows, { live: opts.live }).flatMap((item) => shownAssistantRows(item, rows, opts.workOpen)));
  const reachable = pending.filter((i) => shown.has(i)).sort((a, b) => a - b);
  return reachable.length ? { row: reachable[0], count: reachable.length } : null;
}
