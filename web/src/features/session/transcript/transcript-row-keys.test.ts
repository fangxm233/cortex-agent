import { describe, expect, it } from 'vitest';
import type { SessionTranscript, TranscriptMessage } from '@cortex-agent/ui-contract';
import { buildTranscriptRows, chatRowKey, type ChatRow, type LiveSessionMessage } from './transcript-vm';
import { layoutTurns } from './turn-layout';

const DAY1 = '2026-07-07T07:42:00.000Z';
const DAY2 = '2026-07-08T07:42:00.000Z';

function msg(type: TranscriptMessage['type'], text: string, ts = DAY2, extra: Partial<TranscriptMessage> = {}): TranscriptMessage {
  return {
    type, text: type === 'tool' ? null : text, toolName: type === 'tool' ? 'Bash' : null,
    toolInput: type === 'tool' ? text : null, ts, elapsedMs: null, ...extra,
  };
}

// The whole session: turn 0 on day 1 (rows 0-1), turns 1-2 on day 2 (rows 2-6).
const TURNS: SessionTranscript['turns'] = [
  { turnIndex: 0, messages: [msg('user', 'first', DAY1), msg('assistant', 'one', DAY1)] },
  { turnIndex: 1, messages: [msg('user', 'second'), msg('tool', 'ls'), msg('tool', 'pwd')] },
  { turnIndex: 2, messages: [msg('user', 'third'), msg('assistant', 'three')] },
];

function page(startRow: number, turns: SessionTranscript['turns']): SessionTranscript {
  return { sessionId: 's1', turns, page: { startRow, hasMore: startRow > 0 } };
}

const keys = (rows: ChatRow[]): string[] => rows.map((row, i) => chatRowKey(row, i));

describe('transcript row keys', () => {
  it('are the absolute rows the messages came from; a tool run goes by its first call', () => {
    const rows = buildTranscriptRows({ sessionId: 's1', turns: TURNS }, []);
    expect(rows.map((row) => row.kind)).toEqual(['divider', 'user', 'assistant', 'divider', 'user', 'tools', 'user', 'assistant']);
    expect(keys(rows)).toEqual(['d0', '0', '1', 'd2', '2', '3', '5', '6']);
  });

  it('stay the same when an older page lands above the loaded one', () => {
    const tail = buildTranscriptRows(page(5, [TURNS[2]]), []);
    const more = buildTranscriptRows(page(2, [TURNS[1], TURNS[2]]), []);
    const all = buildTranscriptRows(page(0, TURNS), []);
    expect(keys(tail)).toEqual(['5', '6']);
    expect(keys(more).slice(-2)).toEqual(keys(tail));
    expect(keys(all).slice(-keys(more).length)).toEqual(keys(more));
  });

  it('leave a partly loaded first day undated until the rows above it load', () => {
    expect(buildTranscriptRows(page(2, [TURNS[1], TURNS[2]]), []).map((row) => row.kind))
      .toEqual(['user', 'tools', 'user', 'assistant']);
  });

  it('only strip the scheduled prefix off the session\'s own first row', () => {
    const fired = [{ turnIndex: 0, messages: [msg('user', '[Scheduled Task] scan')] }];
    expect(buildTranscriptRows(page(0, fired), [], { stripScheduledPrefix: true })[1]).toMatchObject({ text: 'scan' });
    const later = [{ turnIndex: 4, messages: [msg('user', '[Scheduled Task] scan')] }];
    expect(buildTranscriptRows(page(9, later), [], { stripScheduledPrefix: true })[0]).toMatchObject({ text: '[Scheduled Task] scan' });
  });

  it('give a live row the row it will land at, so the stored row takes over without a remount', () => {
    const loaded = page(5, [TURNS[2]]);
    const preview = buildTranscriptRows(loaded, [], { streamingText: 'four' }).at(-1)!;
    const live: LiveSessionMessage[] = [{ sessionId: 's1', role: 'assistant', text: 'four', ts: DAY2 }];
    const committed = buildTranscriptRows(loaded, live).at(-1)!;
    const stored = buildTranscriptRows(page(5, [{ turnIndex: 2, messages: [...TURNS[2].messages, msg('assistant', 'four')] }]), live).at(-1)!;
    expect([preview.key, committed.key, stored.key]).toEqual(['7', '7', '7']);
  });

  it('do not count a subagent\'s own live rows toward the session\'s rows', () => {
    const live: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'tool', text: '', toolName: 'Read', toolInput: 'a', ts: DAY2, subagentId: 'child' },
      { sessionId: 's1', role: 'assistant', text: 'after', ts: DAY2 },
    ];
    const rows = buildTranscriptRows(page(5, [TURNS[2]]), live, { running: true });
    expect(rows.at(-1)).toMatchObject({ text: 'after', key: '7' });
  });

  it('key a work fold by its first row', () => {
    const rows = buildTranscriptRows(page(5, [{ turnIndex: 2, messages: [
      msg('user', 'go'), msg('tool', 'a'), msg('assistant', 'note'), msg('tool', 'b'), msg('assistant', 'done'),
    ] }]), []);
    const work = layoutTurns(rows).find((item) => item.kind === 'work');
    expect(work?.kind === 'work' && work.key).toBe('work-6');
  });
});
