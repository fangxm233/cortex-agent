import { describe, it, expect } from 'vitest';
import type { SessionTranscript, TranscriptMessage } from '@cortex-agent/ui-contract';
import { deltaBase, flattenTurns, groupRows, mergeTranscriptDelta, prependTranscriptPage } from './transcript-delta';
import { buildTranscriptRows } from './transcript-vm';

function message(text: string): TranscriptMessage {
  return { type: 'assistant', text, toolName: null, toolInput: null, ts: '2026-09-09T00:00:00.000Z', elapsedMs: null };
}

const cached: SessionTranscript = {
  sessionId: 's1',
  cursor: 'e1:2',
  turns: [
    { turnIndex: 0, messages: [message('one'), message('answer one')] },
    { turnIndex: 1, messages: [message('two')] },
  ],
};

describe('transcript delta merge', () => {
  it('returns a whole response untouched', () => {
    const whole: SessionTranscript = { sessionId: 's1', turns: [{ turnIndex: 0, messages: [message('fresh')] }], cursor: 'e1:9' };
    expect(mergeTranscriptDelta(cached, whole)).toBe(whole);
  });

  it('overwrites a changed row and appends a new one, keeping turn grouping', () => {
    const merged = mergeTranscriptDelta(cached, {
      sessionId: 's1',
      turns: [],
      cursor: 'e1:5',
      delta: {
        total: 4,
        changed: [
          { index: 1, turnIndex: 0, message: message('answer one, expanded') },
          { index: 3, turnIndex: 1, message: message('answer two') },
        ],
      },
    });
    expect(merged!.turns.map((turn) => [turn.turnIndex, turn.messages.map((m) => m.text)])).toEqual([
      [0, ['one', 'answer one, expanded']],
      [1, ['two', 'answer two']],
    ]);
    expect(merged!.cursor).toBe('e1:5');
    expect(merged!.delta).toBeUndefined();
  });

  it('drops rows past the reported total, which is how a rewind shortens the transcript', () => {
    const merged = mergeTranscriptDelta(cached, {
      sessionId: 's1', turns: [], cursor: 'e1:6',
      delta: { total: 1, changed: [] },
    });
    expect(merged!.turns).toEqual([{ turnIndex: 0, messages: [expect.objectContaining({ text: 'one' })] }]);
  });

  it('bails out instead of inventing rows it was never sent', () => {
    // No cached transcript to fold onto.
    expect(mergeTranscriptDelta(undefined, { sessionId: 's1', turns: [], delta: { total: 1, changed: [] } })).toBeNull();
    // A gap: index 5 with only 3 rows cached would leave holes at 3 and 4.
    expect(mergeTranscriptDelta(cached, {
      sessionId: 's1', turns: [],
      delta: { total: 6, changed: [{ index: 5, turnIndex: 2, message: message('orphan') }] },
    })).toBeNull();
    // A total larger than what the merge can account for.
    expect(mergeTranscriptDelta(cached, { sessionId: 's1', turns: [], delta: { total: 9, changed: [] } })).toBeNull();
  });

  it('runtime-only summary changes converge with reload despite an unchanged cursor and stale tail', () => {
    const initial: SessionTranscript = {
      sessionId: 's1', cursor: 'e1:2',
      turns: [{ turnIndex: 0, messages: [{ ...message(''), type: 'tool', toolName: 'Agent', subagentId: 'child' }] }],
      subagentSummaries: [{ id: 'child', toolCount: 0, hasDetails: false, structurallyOpen: true, status: 'running' }],
    };
    expect(buildTranscriptRows(initial, [], { running: false }).find(row => row.kind === 'subagent')).toMatchObject({ status: 'running' });
    const subagentSummaries: SessionTranscript['subagentSummaries'] = [
      { ...initial.subagentSummaries![0], status: 'completed', structurallyOpen: false },
    ];
    const merged = mergeTranscriptDelta(initial, {
      sessionId: 's1', turns: [], cursor: initial.cursor, subagentSummaries, delta: { total: 1, changed: [] },
    })!;
    const staleTail = [{ sessionId: 's1', role: 'assistant' as const, text: 'late', ts: '2026-09-09T00:00:01Z', subagentId: 'child' }];
    const status = (transcript: SessionTranscript, tail = staleTail) =>
      buildTranscriptRows(transcript, tail, { running: true }).find(row => row.kind === 'subagent');
    expect(status(merged)).toMatchObject({ status: 'done' });
    expect(status({ ...initial, subagentSummaries }, [])).toMatchObject({ status: 'done' });
    expect(initial.subagentSummaries![0].status).toBe('running');
  });

  it('round-trips turns through the flat form', () => {
    expect(groupRows(flattenTurns(cached.turns))).toEqual(cached.turns);
  });
});

// A page holding rows 10-12 of a longer transcript: turn 4 (rows 10-11) and turn 5 (row 12).
const paged: SessionTranscript = {
  sessionId: 's1',
  cursor: 'e1:20',
  page: { startRow: 10, hasMore: true },
  turns: [
    { turnIndex: 4, messages: [message('r10'), message('r11')] },
    { turnIndex: 5, messages: [message('r12')] },
  ],
};

const textsOf = (transcript: SessionTranscript): string[] => flattenTurns(transcript.turns).map((row) => row.message.text ?? '');

describe('transcript delta merge onto a page', () => {
  const delta = (total: number, changed: [number, number, string][]): SessionTranscript => ({
    sessionId: 's1', turns: [], cursor: 'e1:30',
    delta: { total, changed: changed.map(([index, turnIndex, text]) => ({ index, turnIndex, message: message(text) })) },
  });

  it('places rows by their offset from the page start and keeps the page', () => {
    const merged = mergeTranscriptDelta(paged, delta(14, [[11, 4, 'r11 edited'], [13, 5, 'r13']]))!;
    expect(textsOf(merged)).toEqual(['r10', 'r11 edited', 'r12', 'r13']);
    expect(merged.page).toEqual(paged.page);
    expect(merged.cursor).toBe('e1:30');
  });

  it('ignores changes above the page', () => {
    const merged = mergeTranscriptDelta(paged, delta(13, [[3, 1, 'old row'], [12, 5, 'r12 edited']]))!;
    expect(textsOf(merged)).toEqual(['r10', 'r11', 'r12 edited']);
  });

  it('cuts a rewind that lands inside the page; one that removes the whole page re-reads', () => {
    expect(textsOf(mergeTranscriptDelta(paged, delta(11, []))!)).toEqual(['r10']);
    expect(mergeTranscriptDelta(paged, delta(10, []))).toBeNull();
    expect(mergeTranscriptDelta(paged, delta(4, []))).toBeNull();
  });

  it('bails out on a hole after the page', () => {
    expect(mergeTranscriptDelta(paged, delta(15, [[14, 5, 'r14']]))).toBeNull();
    expect(mergeTranscriptDelta(paged, delta(15, []))).toBeNull();
  });

  it('folds onto the newest cache only while it holds the cursor the delta was asked with', () => {
    const prepended = { ...paged, page: { startRow: 8, hasMore: true } };
    expect(deltaBase(paged, prepended)).toBe(prepended);
    expect(deltaBase(paged, { ...prepended, cursor: 'e1:25' })).toBe(paged);
    expect(deltaBase(paged, undefined)).toBe(paged);
  });
});

describe('older transcript pages', () => {
  const older: SessionTranscript = {
    sessionId: 's1', cursor: 'e1:22',
    page: { startRow: 7, hasMore: true },
    turns: [{ turnIndex: 3, messages: [message('r7'), message('r8'), message('r9')] }],
  };
  const asked = { beforeRow: 10, cursor: 'e1:20' };

  it('go in front of the cache, which keeps the cursor it had when the page was asked for', () => {
    const latest = { ...paged, cursor: 'e1:21' };
    const next = prependTranscriptPage(latest, older, asked)!;
    expect(textsOf(next)).toEqual(['r7', 'r8', 'r9', 'r10', 'r11', 'r12']);
    expect(next.turns.map((turn) => turn.turnIndex)).toEqual([3, 4, 5]);
    expect(next.page).toEqual({ startRow: 7, hasMore: true });
    expect(next.cursor).toBe('e1:20');
  });

  it('are dropped when the cache no longer starts where they end', () => {
    const extended = { ...paged, page: { startRow: 7, hasMore: true } };
    expect(prependTranscriptPage(extended, older, asked)).toBe(extended);
    const reread = { ...paged, cursor: 'e2:1' };
    expect(prependTranscriptPage(reread, older, asked)).toBe(reread);
    const unpaged = { ...older, page: undefined };
    expect(prependTranscriptPage(paged, unpaged, asked)).toBe(paged);
  });

  it('send the caller back to the tail when the session was rewritten meanwhile', () => {
    expect(prependTranscriptPage(paged, { ...older, cursor: 'e2:3' }, asked)).toBeNull();
    expect(prependTranscriptPage(undefined, older, asked)).toBeNull();
  });
});
