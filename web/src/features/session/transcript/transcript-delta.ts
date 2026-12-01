import type { SessionTranscript, TranscriptMessage, TranscriptTurn } from '@cortex-agent/ui-contract';

// WHY THIS EXISTS: the transcript is the authority the live SSE tail converges onto, so every
// `session.message` / `session.turn` / decision event invalidates it and the query refetches. On a
// long session that meant re-sending — and re-rendering — the entire conversation many times a
// minute. With a cursor the server answers "here are the rows that changed", and this module turns
// that answer back into the same whole `SessionTranscript` the rest of the UI already consumes.
// Nothing downstream (transcript-vm, MessageStream) knows a delta happened.

/** One transcript row with the turn it belongs to — the flat form a delta addresses by index. */
export interface FlatTranscriptRow {
  turnIndex: number;
  message: TranscriptMessage;
}

export function flattenTurns(turns: readonly TranscriptTurn[]): FlatTranscriptRow[] {
  const rows: FlatTranscriptRow[] = [];
  for (const turn of turns) {
    for (const message of turn.messages) rows.push({ turnIndex: turn.turnIndex, message });
  }
  return rows;
}

/** Regroup flat rows into turns, preserving first-seen turn order (what the server emits). */
export function groupRows(rows: readonly FlatTranscriptRow[]): TranscriptTurn[] {
  const byTurn = new Map<number, TranscriptTurn>();
  const order: number[] = [];
  for (const row of rows) {
    let turn = byTurn.get(row.turnIndex);
    if (!turn) {
      turn = { turnIndex: row.turnIndex, messages: [] };
      byTurn.set(row.turnIndex, turn);
      order.push(row.turnIndex);
    }
    turn.messages.push(row.message);
  }
  return order.map((index) => byTurn.get(index)!);
}

/**
 * Fold a response onto the transcript already in cache.
 *
 * A response without `delta` is already whole — it is returned as is. A delta is applied by
 * position: changed rows overwrite or extend, then the list is cut to `total`, which is how a
 * rewind removes rows. A paged cache holds rows from `page.startRow` on: changes above it are
 * ignored (the page that holds them is read when it is loaded). Returns null when the delta cannot
 * be applied (no cached transcript, a gap the delta does not cover, or a rewind that removed every
 * row the page held); the caller must then re-read without a cursor.
 */
export function mergeTranscriptDelta(
  previous: SessionTranscript | undefined,
  response: SessionTranscript,
): SessionTranscript | null {
  const delta = response.delta;
  if (!delta) return response;
  if (!previous) return null;
  const startRow = previous.page?.startRow ?? 0;
  if (startRow > 0 && delta.total <= startRow) return null;

  const rows = flattenTurns(previous.turns);
  for (const row of delta.changed) {
    const at = row.index - startRow;
    if (at < 0) continue;
    if (at > rows.length) return null; // a hole we cannot fill
    rows[at] = { turnIndex: row.turnIndex, message: row.message };
  }
  if (delta.total - startRow > rows.length) return null; // rows we were never sent
  rows.length = delta.total - startRow;

  const { delta: _applied, ...rest } = response;
  return { ...rest, ...(previous.page ? { page: previous.page } : {}), turns: groupRows(rows) };
}

/** The cached transcript a delta answer folds onto: the newest one when only an older page was put
 *  in front of it meanwhile (same cursor), else the one the request was computed from. */
export function deltaBase(asked: SessionTranscript, latest: SessionTranscript | undefined): SessionTranscript {
  return latest && latest.cursor === asked.cursor ? latest : asked;
}

function cursorEpoch(cursor: string | undefined): string | null {
  const at = cursor?.lastIndexOf(':') ?? -1;
  return at > 0 ? cursor!.slice(0, at) : null;
}

/**
 * Put an older page in front of the cached transcript. The result carries the cursor the cache had
 * when the page was asked for: a row of either part that changed after it is re-sent by the next
 * delta like any other.
 *
 * Returns `latest` unchanged when it no longer starts where the page ends (it was replaced or
 * already extended meanwhile), and null when the session was rewritten after the page was asked
 * for — the caller then re-reads the tail.
 */
export function prependTranscriptPage(
  latest: SessionTranscript | undefined,
  older: SessionTranscript,
  asked: { beforeRow: number; cursor: string | undefined },
): SessionTranscript | null {
  const epoch = cursorEpoch(asked.cursor);
  if (!latest) return null;
  if (cursorEpoch(latest.cursor) !== epoch || !older.page || latest.page?.startRow !== asked.beforeRow) return latest;
  if (epoch === null || cursorEpoch(older.cursor) !== epoch) return null;
  return {
    ...latest,
    cursor: asked.cursor,
    turns: groupRows([...flattenTurns(older.turns), ...flattenTurns(latest.turns)]),
    page: older.page,
  };
}
