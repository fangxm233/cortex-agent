import { test } from 'vitest';
import assert from 'node:assert/strict';
import { handleSessionsTranscript } from '../../../src/domain/ui-service/query/sessions.js';
import { queryInputSchemas } from '../../../src/domain/ui-service/input-schemas.js';
import type { SessionTranscript } from '../../../src/domain/ui-service/types.js';
import { makeUiDeps, type UiDepsOverrides } from './ui-deps-fixture.js';

// Turns of 2, 3, 1 and 4 rows: rows 0-1 are turn 0, 2-4 turn 1, 5 turn 2, 6-9 turn 3.
const TURN_SIZES = [2, 3, 1, 4];

function compactEvents() {
  const events: Record<string, unknown>[] = [];
  TURN_SIZES.forEach((size, turnIndex) => {
    for (let k = 0; k < size; k++) {
      const row = events.length;
      events.push({
        type: k === 0 ? 'user' : 'assistant', text: `r${row}`, turnIndex,
        ts: new Date(Date.UTC(2026, 10, 30, 0, 0, row)).toISOString(), elapsedMs: row === 0 ? null : 1000 + row,
      });
    }
  });
  return events;
}

function read(params: Record<string, unknown>): Promise<SessionTranscript> {
  const events = compactEvents();
  const deps = makeUiDeps({
    conversationHistory: {
      getCompactHistoryAt: async () => ({
        value: { sessionId: 's', events, committedSourceIds: [], subagentSummaries: [], eventRevs: events.map((_, i) => i + 1) },
        cursor: '0:10',
      }),
    },
  } as unknown as UiDepsOverrides);
  return handleSessionsTranscript(deps, { sessionId: 's', compactSubagents: true, ...params });
}

function texts(transcript: SessionTranscript): string[] {
  return transcript.turns.flatMap((turn) => turn.messages.map((message) => message.text ?? ''));
}

test('without page parameters the whole transcript is sent and no page is reported', async () => {
  const whole = await read({});
  assert.equal(texts(whole).length, 10);
  assert.equal(whole.page, undefined);
});

test('a tail page is whole turns from the end, reaching back to at least tailRows rows', async () => {
  const cases: [number, number, boolean][] = [[3, 6, true], [4, 6, true], [5, 5, true], [6, 2, true], [10, 0, false], [100, 0, false]];
  for (const [tailRows, startRow, hasMore] of cases) {
    const page = await read({ tailRows });
    assert.deepEqual(page.page, { startRow, hasMore }, `tailRows=${tailRows}`);
    assert.equal(texts(page)[0], `r${startRow}`);
    assert.equal(texts(page).length, 10 - startRow);
  }
  const oversized = await read({ tailRows: 1 });
  assert.deepEqual(oversized.turns.map((turn) => turn.turnIndex), [3], 'one turn larger than the page is sent whole');
});

test('an older page is the whole turns before beforeRow', async () => {
  const older = await read({ beforeRow: 6, pageRows: 2 });
  assert.deepEqual(older.page, { startRow: 2, hasMore: true });
  assert.deepEqual(texts(older), ['r2', 'r3', 'r4', 'r5']);

  assert.deepEqual((await read({ beforeRow: 6 })).page, { startRow: 5, hasMore: true }, 'one turn by default');
  assert.deepEqual((await read({ beforeRow: 2, pageRows: 400 })).page, { startRow: 0, hasMore: false });
  const empty = await read({ beforeRow: 0, pageRows: 5 });
  assert.deepEqual(empty.page, { startRow: 0, hasMore: false });
  assert.deepEqual(empty.turns, []);
  const past = await read({ beforeRow: 50, pageRows: 1 });
  assert.deepEqual(past.page, { startRow: 6, hasMore: true }, 'a row past the end reads as the end');
  assert.deepEqual((await read({ beforeRow: 6, pageRows: 1, tailRows: 3 })).page, { startRow: 5, hasMore: true }, 'beforeRow wins');
});

test('a page keeps the elapsed time measured across the whole stream', async () => {
  const page = await read({ tailRows: 3 });
  assert.equal(page.turns[0].messages[0].elapsedMs, 1006);
});

test('a delta answers a live cursor whatever the page parameters; a void cursor gets the page', async () => {
  const delta = await read({ tailRows: 3, since: '0:8' });
  assert.equal(delta.page, undefined);
  assert.deepEqual(delta.delta?.changed.map((row) => row.index), [8, 9]);
  assert.equal(delta.delta?.total, 10);

  const rewritten = await read({ tailRows: 3, since: '1:8' });
  assert.equal(rewritten.delta, undefined);
  assert.deepEqual(rewritten.page, { startRow: 6, hasMore: true });
});

test('page parameters must be whole, non-negative row counts', () => {
  const schema = queryInputSchemas['sessions.transcript'];
  assert.deepEqual(schema.parse({ sessionId: 's', beforeRow: 0, pageRows: 400 }), { sessionId: 's', beforeRow: 0, pageRows: 400 });
  for (const bad of [{ tailRows: 0 }, { tailRows: -1 }, { tailRows: 1.5 }, { beforeRow: -1 }, { pageRows: 0 }]) {
    assert.throws(() => schema.parse({ sessionId: 's', ...bad }), JSON.stringify(bad));
  }
});
