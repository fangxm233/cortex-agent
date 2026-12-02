import { describe, it, expect } from 'vitest';
import { en, zh } from '@/i18n';
import {
  buildTranscriptRows,
  capsDayDivider,
  liveToMessage,
  currentTurnClock,
  turnClockElapsedMs,
  resolveRunning,
  resolveBackgroundRunning,
  resolveTurns,
  rewindStats,
  assistantTurnCopyTargets,
  applyAssistantDelta,
  endStreamingBlock,
  initialAssistantPreviewState,
  applyAssistantPreviewDelta,
  finalizeAssistantPreview,
  applyDelivered,
  reconcilePendingUserMessages,
  toolCallLabel,
  systemOriginLabel,
  systemOriginDisplay,
  systemOriginBody,
  systemOriginSummary,
  type ChatRow,
  type LiveSessionMessage,
  type PendingUserMessage,
  type StreamingBlock,
} from './transcript-vm';
import type { SessionTranscript } from '@cortex-agent/ui-contract';

const T = '2026-07-07T07:42:00.000Z';

function tx(turns: SessionTranscript['turns']): SessionTranscript {
  return { sessionId: 's1', turns };
}

describe('assistantTurnCopyTargets', () => {
  it('places one combined copy target after the final assistant or trailing tools', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'part one', streaming: false },
      { kind: 'tools', count: 1, calls: [{ kind: 'read', input: 'a.md' }] },
      { kind: 'assistant', text: 'part two', streaming: false },
      { kind: 'tools', count: 1, calls: [{ kind: 'bash', input: 'pwd' }] },
      { kind: 'user', text: 'second' },
      { kind: 'notice', level: 'info', text: 'notice' },
      { kind: 'assistant', text: 'next turn', streaming: false },
    ];

    expect([...assistantTurnCopyTargets(rows)]).toEqual([
      [4, 'part one\n\npart two'],
      [7, 'next turn'],
    ]);
  });

  it('moves the target past trailing subagents and interaction content', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'question' },
      { kind: 'assistant', text: 'main answer', streaming: false },
      {
        kind: 'subagent', id: 'tu_a', agentType: 'explore', description: 'inspect',
        prompt: 'inspect', model: 'model-x', status: 'done', toolCount: 1,
        children: [{ kind: 'assistant', text: 'child detail', streaming: false }],
      },
      { kind: 'interaction', subtype: 'plan', text: 'approval requested' },
    ];

    expect([...assistantTurnCopyTargets(rows)]).toEqual([[3, 'main answer']]);
  });

  it('carries the turn past a system-authored user row so the button lands at the bottom', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'question' },
      { kind: 'assistant', text: 'running it in the background', streaming: false },
      { kind: 'user', text: '<system-reminder>agent done</system-reminder>', systemOrigin: 'agent-result' },
      { kind: 'notice', level: 'info', text: 'Background agent result' },
      { kind: 'tools', count: 2, calls: [{ kind: 'bash', input: 'git diff' }] },
      { kind: 'user', text: 'next human message' },
      { kind: 'assistant', text: 'new turn', streaming: false },
    ];

    expect([...assistantTurnCopyTargets(rows)]).toEqual([
      [4, 'running it in the background'],
      [6, 'new turn'],
    ]);
  });

  it('keys the trailing system row so a still-running turn keeps the button at the bottom', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'question' },
      { kind: 'assistant', text: 'three agents are running', streaming: false },
      {
        kind: 'subagent', id: 'tu_a', agentType: 'explore', description: 'design map',
        prompt: 'map it', model: 'model-x', status: 'done', toolCount: 54, children: [],
      },
      { kind: 'user', text: '<system-reminder>agent done</system-reminder>', systemOrigin: 'agent-result' },
    ];

    expect([...assistantTurnCopyTargets(rows)]).toEqual([[3, 'three agents are running']]);
  });

  it('ignores empty assistant text and turns without assistant text', () => {
    const rows: ChatRow[] = [
      { kind: 'assistant', text: '', streaming: false },
      { kind: 'user', text: 'question' },
      { kind: 'interaction', subtype: 'ask-user', text: 'answer me' },
    ];

    expect([...assistantTurnCopyTargets(rows)]).toEqual([]);
  });

  it('offers nothing to copy for the turn still being written, and keeps the earlier turns', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'first' },
      { kind: 'assistant', text: 'first answer', streaming: false },
      { kind: 'user', text: 'second' },
      { kind: 'assistant', text: 'half an answer', streaming: false },
      { kind: 'tools', count: 1, calls: [{ kind: 'bash', input: 'pwd' }] },
    ];
    expect([...assistantTurnCopyTargets(rows, { live: true })]).toEqual([[1, 'first answer']]);
    expect([...assistantTurnCopyTargets(rows)]).toEqual([[1, 'first answer'], [4, 'half an answer']]);
  });

  it('keeps a message the agent has not read yet inside the running turn', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'question' },
      { kind: 'assistant', text: 'working on it', streaming: false },
      { kind: 'tools', count: 1, calls: [{ kind: 'bash', input: 'pwd' }] },
      { kind: 'user', text: 'also check the docs', pending: true },
    ];
    // Live: the running turn has no button yet, and the unread message does not split it off.
    expect([...assistantTurnCopyTargets(rows, { live: true })]).toEqual([]);
    // Settled: the button stays on the reply, above the unread message.
    expect([...assistantTurnCopyTargets(rows)]).toEqual([[2, 'working on it']]);
  });
});

describe('buildTranscriptRows', () => {
  it('keeps the same assistant timestamp in live and persisted rows, but not in a preview', () => {
    const live = buildTranscriptRows(tx([]), [{ sessionId: 's1', role: 'assistant', text: '![plot](a.png)', ts: T }]);
    const persisted = buildTranscriptRows(tx([{ turnIndex: 0, messages: [{
      type: 'assistant', text: '![plot](a.png)', ts: T, toolName: null, toolInput: null, elapsedMs: null,
    }] }]), []);
    expect(live.find((row) => row.kind === 'assistant')).toEqual(persisted.find((row) => row.kind === 'assistant'));
    expect(live.find((row) => row.kind === 'assistant')).toHaveProperty('ts', T);
    const preview = buildTranscriptRows(tx([]), [], { streamingText: '![plot](a.png)' });
    expect(preview.find((row) => row.kind === 'assistant')).not.toHaveProperty('ts');
  });

  it('qualifies fetched and live remote tools with their device', () => {
    expect(toolCallLabel('remote_bash', 'hub')).toBe('bash:hub');
    expect(toolCallLabel('mcp__cortex__remote_read', 'gpu')).toBe('read:gpu');
    expect(toolCallLabel('remote_write')).toBe('remote_write');
    expect(toolCallLabel('Bash', 'hub')).toBe('Bash');

    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{
        type: 'tool', text: null, toolName: 'remote_bash', toolInput: 'pwd', toolDevice: 'hub',
        ts: T, elapsedMs: null,
      }] }]),
      [{
        sessionId: 's1', role: 'tool', text: '', toolName: 'remote_grep', toolInput: 'needle',
        toolDevice: 'gpu', ts: '2026-07-07T07:42:01.000Z',
      }],
    );

    expect(rows.find((row) => row.kind === 'tools')).toMatchObject({
      calls: [{ kind: 'bash:hub' }, { kind: 'grep:gpu' }],
    });
  });

  it('carries a tool call\'s description from the transcript and the live tail', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{
        type: 'tool', text: null, toolName: 'Bash', toolInput: 'pwd', toolDescription: 'Show the directory',
        ts: T, elapsedMs: null,
      }] }]),
      [{
        sessionId: 's1', role: 'tool', text: '', toolName: 'Grep', toolInput: 'needle',
        toolDescription: 'Find the needle', ts: '2026-07-07T07:42:01.000Z',
      }],
    );

    expect(rows.find((row) => row.kind === 'tools')).toMatchObject({
      calls: [{ input: 'pwd', description: 'Show the directory' }, { input: 'needle', description: 'Find the needle' }],
    });
  });

  it('empty transcript with no live tail → no rows', () => {
    expect(buildTranscriptRows(tx([]), [])).toEqual([]);
  });

  it('a user + assistant turn → divider, user bubble, assistant block', () => {
    const rows = buildTranscriptRows(
      tx([
        {
          turnIndex: 0,
          messages: [
            { type: 'user', text: 'hi there', toolName: null, toolInput: null, ts: T, elapsedMs: null },
            { type: 'assistant', text: 'hello back', toolName: null, toolInput: null, ts: T, elapsedMs: 1000 },
          ],
        },
      ]),
      [],
    );
    expect(rows[0].kind).toBe('divider');
    expect(rows[1]).toEqual({ kind: 'user', text: 'hi there', turnIndex: 0, ts: T, key: '0' });
    expect(rows[2]).toEqual({ kind: 'assistant', text: 'hello back', streaming: false, ts: T, key: '1' });
  });

  it('maps fetched and live assistant notices to notice rows', () => {
    const fetched = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{
        type: 'assistant',
        text: 'Context auto-compacted.',
        toolName: null,
        toolInput: null,
        noticeLevel: 'info',
        ts: T,
        elapsedMs: null,
      }] }]),
      [],
    );
    const authAction = {
      kind: 'auth-login' as const, noticeId: 'notice-web',
      backend: 'pi' as const, provider: 'deepseek', authType: 'api_key' as const,
    };
    const live = buildTranscriptRows(
      tx([]),
      [{
        sessionId: 's1', role: 'assistant', text: 'Heads up', noticeLevel: 'warning',
        authAction, ts: T,
      }],
    );

    expect(fetched[1]).toEqual({ kind: 'notice', level: 'info', text: 'Context auto-compacted.', key: '0' });
    expect(live[1]).toEqual({
      kind: 'notice', level: 'warning', text: 'Heads up', authAction, key: '0',
    });
    expect(fetched.some((row) => row.kind === 'assistant')).toBe(false);
  });

  it('carries a notice action onto the row from both the snapshot and the live tail', () => {
    const noticeAction = { kind: 'cancel-resume' as const };
    const fetched = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{
        type: 'assistant',
        text: 'Rate limited',
        toolName: null,
        toolInput: null,
        noticeLevel: 'warning',
        noticeAction,
        ts: T,
        elapsedMs: null,
      }] }]),
      [],
    );
    const live = buildTranscriptRows(
      tx([]),
      [{ sessionId: 's1', role: 'assistant', text: 'Rate limited', noticeLevel: 'warning', noticeAction, ts: T }],
    );

    expect(fetched[1]).toEqual({ kind: 'notice', level: 'warning', text: 'Rate limited', noticeAction, key: '0' });
    expect(live[1]).toEqual({ kind: 'notice', level: 'warning', text: 'Rate limited', noticeAction, key: '0' });
  });

  it('consecutive tool messages collapse into one tools row with each call', () => {
    const rows = buildTranscriptRows(
      tx([
        {
          turnIndex: 0,
          messages: [
            { type: 'user', text: 'go', toolName: null, toolInput: null, ts: T, elapsedMs: null },
            { type: 'tool', text: null, toolName: 'read', toolInput: 'a.md', ts: T, elapsedMs: 0 },
            { type: 'tool', text: null, toolName: 'bash', toolInput: 'ls', ts: T, elapsedMs: 0 },
            { type: 'assistant', text: 'done', toolName: null, toolInput: null, ts: T, elapsedMs: 0 },
          ],
        },
      ]),
      [],
    );
    const tools = rows.find((r) => r.kind === 'tools');
    expect(tools).toEqual({
      kind: 'tools',
      key: '1',
      count: 2,
      calls: [
        { kind: 'read', input: 'a.md' },
        { kind: 'bash', input: 'ls' },
      ],
    });
  });

  describe('calls whose result carried images', () => {
    const img = (name: string) => ({ name, path: `workspace/tool-images/s1/${name}`, size: 4, mimeType: 'image/png', type: 'image' as 'image' | 'file' });
    const tool = (toolName: string, toolInput: string, attachments?: ReturnType<typeof img>[], extra: Record<string, unknown> = {}) => ({
      type: 'tool' as const, text: null, toolName, toolInput, ts: T, elapsedMs: 0,
      ...(attachments ? { attachments } : {}), ...extra,
    });
    const user = { type: 'user' as const, text: 'go', toolName: null, toolInput: null, ts: T, elapsedMs: null };
    const toolRows = (rows: ChatRow[]) => rows.filter((r): r is Extract<ChatRow, { kind: 'tools' }> => r.kind === 'tools');

    it('split out of a run in call order: adjacent image reads share a row, alternation stays alternating', () => {
      const alternating = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user, tool('Bash', 'ls'), tool('Read', '/a.png', [img('a-0.png')]), tool('Grep', 'x'), tool('Read', '/b.png', [img('b-0.png'), img('b-1.png')]),
      ] }]), []));
      expect(alternating).toEqual([
        { kind: 'tools', key: '1', count: 1, calls: [{ kind: 'Bash', input: 'ls' }] },
        { kind: 'tools', key: '2', count: 1, calls: [{ kind: 'Read', input: '/a.png', images: [{ name: 'a.png', path: 'workspace/tool-images/s1/a-0.png' }] }] },
        { kind: 'tools', key: '3', count: 1, calls: [{ kind: 'Grep', input: 'x' }] },
        { kind: 'tools', key: '4', count: 1, calls: [{ kind: 'Read', input: '/b.png', images: [
          { name: 'b.png', path: 'workspace/tool-images/s1/b-0.png' },
          { name: 'b.png', path: 'workspace/tool-images/s1/b-1.png' },
        ] }] },
      ]);

      const grouped = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user, tool('Read', '/a.png', [img('a-0.png')]), tool('Read', '/b.png', [img('b-0.png')]), tool('Bash', 'ls'), tool('Grep', 'x'),
      ] }]), []));
      expect(grouped.map((r) => r.calls.map((c) => c.kind))).toEqual([['Read', 'Read'], ['Bash', 'Grep']]);
    });

    it('a run of image reads alone is one row; non-image attachments do not count', () => {
      const onlyImages = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user, tool('Read', '/a.png', [img('a-0.png')]), tool('Read', '/b.png', [img('b-0.png')]),
      ] }]), []));
      expect(onlyImages).toHaveLength(1);
      expect(onlyImages[0].count).toBe(2);

      const fileOnly = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user, tool('Read', '/a.pdf', [{ ...img('a.pdf'), type: 'file' }]),
      ] }]), []));
      expect(fileOnly[0].calls[0].images).toBeUndefined();
    });

    it("a read call's image goes by the file it read; anything else keeps the stored name", () => {
      const names = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user,
        tool('Read', '/work/cam 1.png', [img('toolu_1-0.png')]),
        tool('read', 'shots\\arm.jpg', [img('call_2-0.jpg')]),
        tool('mcp__cortex-core__remote_read', '/data/plot.png', [img('toolu_3-0.png')], { toolDevice: 'gpu' }),
        tool('Read', `/long/${'x'.repeat(110)}…`, [img('toolu_4-0.png')]),
        tool('mcp__shots__capture', 'https://example.com/c.png', [img('toolu_5-0.png')]),
      ] }]), [])).flatMap((r) => r.calls.flatMap((c) => c.images?.map((i) => i.name) ?? []));
      expect(names).toEqual(['cam 1.png', 'arm.jpg', 'plot.png', 'toolu_4-0.png', 'toolu_5-0.png']);
    });

    it('splits inside a subagent block the same way', () => {
      const rows = buildTranscriptRows(tx([{ turnIndex: 0, messages: [
        user,
        tool('Agent', 'look', undefined, { subagentSpawns: [{ id: 'sub-1', type: 'explore', description: 'look' }] }),
        tool('Read', '/a.png', [img('a-0.png')], { subagentId: 'sub-1' }),
        tool('Bash', 'ls', undefined, { subagentId: 'sub-1' }),
      ] }]), [], { running: true });
      const block = rows.find((r): r is Extract<ChatRow, { kind: 'subagent' }> => r.kind === 'subagent');
      expect(toolRows(block!.children).map((r) => r.calls.map((c) => c.kind))).toEqual([['Read'], ['Bash']]);
    });

    it('the refetched row with images wins over the live call that arrived without them', () => {
      const live: LiveSessionMessage[] = [{ sessionId: 's1', role: 'tool', text: '', toolName: 'Read', toolInput: '/a.png', ts: T }];
      const before = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [user] }]), live));
      expect(before[0].calls[0].images).toBeUndefined();
      const after = toolRows(buildTranscriptRows(tx([{ turnIndex: 0, messages: [user, tool('Read', '/a.png', [img('a-0.png')])] }]), live));
      expect(after).toHaveLength(1);
      expect(after[0].calls[0].images).toHaveLength(1);
    });
  });

  it('preserves DEBUG prompt refs and complete per-tool input/results on their rows', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        { type: 'user', text: 'visible', toolName: null, toolInput: null, ts: T, elapsedMs: null, debug: { promptRef: 'prompt:0' } } as any,
        { type: 'tool', text: null, toolName: 'Bash', toolInput: 'echo …', ts: T, elapsedMs: 0, debug: { toolInput: { command: 'echo full', timeout: 120000 }, toolResult: { content: 'line 1\nline 2', isError: false }, overCharacterThreshold: true } } as any,
      ] }]),
      [],
    );

    expect(rows[1]).toMatchObject({ kind: 'user', debug: { promptRef: 'prompt:0' } });
    expect(rows[2]).toEqual({
      kind: 'tools',
      key: '1',
      count: 1,
      calls: [{
        kind: 'Bash',
        input: 'echo …',
        debug: { toolInput: { command: 'echo full', timeout: 120000 }, toolResult: { content: 'line 1\nline 2', isError: false }, overCharacterThreshold: true },
      }],
    });
  });

  it('streaming flag marks only the last assistant row when streaming=true', () => {
    const rows = buildTranscriptRows(
      tx([
        {
          turnIndex: 0,
          messages: [
            { type: 'assistant', text: 'first', toolName: null, toolInput: null, ts: T, elapsedMs: null },
            { type: 'assistant', text: 'second', toolName: null, toolInput: null, ts: T, elapsedMs: 0 },
          ],
        },
      ]),
      [],
      { streaming: true },
    );
    const assistants = rows.filter((r) => r.kind === 'assistant') as Array<{ streaming: boolean }>;
    expect(assistants[0].streaming).toBe(false);
    expect(assistants[1].streaming).toBe(true);
  });

  it('appends live-tail messages after the fetched transcript', () => {
    const live: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'assistant', text: 'streamed reply', ts: T },
    ];
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{ type: 'user', text: 'q', toolName: null, toolInput: null, ts: T, elapsedMs: null }] }]),
      live,
      { streaming: true },
    );
    expect(rows.some((r) => r.kind === 'user' && r.text === 'q')).toBe(true);
    const a = rows.find((r) => r.kind === 'assistant') as { text: string; streaming: boolean };
    expect(a.text).toBe('streamed reply');
    expect(a.streaming).toBe(true);
  });

  it('de-duplicates a live message already present in the fetched transcript', () => {
    const msg = { type: 'assistant' as const, text: 'dup', toolName: null, toolInput: null, ts: T, elapsedMs: null };
    const live: LiveSessionMessage[] = [{ sessionId: 's1', role: 'assistant', text: 'dup', ts: T }];
    const rows = buildTranscriptRows(tx([{ turnIndex: 0, messages: [msg] }]), live);
    expect(rows.filter((r) => r.kind === 'assistant').length).toBe(1);
  });

  it('emits a fresh divider when the calendar day changes', () => {
    const rows = buildTranscriptRows(
      tx([
        { turnIndex: 0, messages: [{ type: 'user', text: 'day1', toolName: null, toolInput: null, ts: '2026-07-06T10:00:00.000Z', elapsedMs: null }] },
        { turnIndex: 1, messages: [{ type: 'user', text: 'day2', toolName: null, toolInput: null, ts: '2026-07-07T10:00:00.000Z', elapsedMs: 86400000 }] },
      ]),
      [],
    );
    expect(rows.filter((r) => r.kind === 'divider').length).toBe(2);
  });
});

describe('current turn clock', () => {
  const mk = (ts: string, elapsedMs: number | null): SessionTranscript['turns'][number]['messages'][number] => ({
    type: 'assistant', text: 'x', toolName: null, toolInput: null, ts, elapsedMs,
  });
  const live = (role: LiveSessionMessage['role'], ts: string, extra: Partial<LiveSessionMessage> = {}): LiveSessionMessage => ({
    sessionId: 's', role, text: 'x', ts, ...extra,
  });

  const at = (ms: number) => new Date(Date.parse(T) + ms).toISOString();
  const base = Date.parse(T);
  const settled = (t: SessionTranscript | undefined) => turnClockElapsedMs(currentTurnClock(t), null);

  it('spans the LAST turn from its opening message to its final row', () => {
    const t = tx([
      { turnIndex: 0, messages: [mk(T, null), mk(at(2500), 2500)] },
      // Last turn opens 7500ms later (the cross-turn idle gap) and then runs for 1500ms.
      { turnIndex: 1, messages: [mk(at(10_000), 7500), mk(at(11_000), 1000), mk(at(11_500), 500)] },
    ]);
    expect(settled(t)).toBe(1500);
  });

  it('keeps the time folded subagent rows took — a span, never a sum of surviving deltas', () => {
    // The compact projection drops a folded subagent row AND its delta, so the surviving rows here
    // only account for 20s of a turn that actually ran 5 minutes.
    const t = tx([
      { turnIndex: 0, messages: [mk(T, null), mk(at(10_000), 10_000), mk(at(300_000), 10_000)] },
    ]);
    expect(settled(t)).toBe(300_000);
  });

  it('returns null for a settled turn with no span (single message / empty / unparsable ts)', () => {
    expect(settled(tx([{ turnIndex: 0, messages: [mk(T, null)] }]))).toBeNull();
    expect(settled(tx([{ turnIndex: 0, messages: [mk('not-a-date', 5000), mk(T, 1000)] }]))).toBeNull();
    expect(settled(tx([]))).toBeNull();
    expect(settled(undefined)).toBeNull();
  });

  it('keeps counting to now while the turn runs, even with only its opening message', () => {
    const clock = currentTurnClock(tx([{ turnIndex: 0, messages: [mk(T, null)] }]));
    expect(turnClockElapsedMs(clock, base + 42_000)).toBe(42_000);
  });

  it('never runs backwards when the local clock trails the newest message', () => {
    const clock = currentTurnClock(tx([{ turnIndex: 0, messages: [mk(T, null), mk(at(9000), 9000)] }]));
    expect(turnClockElapsedMs(clock, base + 5000)).toBe(9000);
  });

  it('starts a just-opened turn from the live tail before the transcript refetch lands', () => {
    const t = tx([{ turnIndex: 0, messages: [mk(T, null), mk(at(2000), 2000)] }]);
    const clock = currentTurnClock(t, [live('assistant', at(2000)), live('user', at(3_600_000))]);
    expect(clock).toEqual({ startMs: base + 3_600_000, lastMs: base + 3_600_000 });
    expect(turnClockElapsedMs(clock, base + 3_605_000)).toBe(5000);
  });

  it('ignores live rows of earlier turns and subagent rows when locating the start', () => {
    const t = tx([{ turnIndex: 1, messages: [mk(at(10_000), null), mk(at(12_000), 2000)] }]);
    const clock = currentTurnClock(t, [
      live('user', at(1000)),
      live('user', at(20_000), { subagentId: 'sub1' }),
      live('tool', at(15_000)),
    ]);
    expect(clock).toEqual({ startMs: base + 10_000, lastMs: base + 15_000 });
  });
});

// snapshot + delta running resolution: the live `session.status` event (delta) wins once received;
// before any event, the authoritative sessions.list snapshot governs; the message-stream heuristic
// is the last resort (old servers with no `running` snapshot field).
describe('resolveRunning', () => {
  it('prefers the live status event over everything', () => {
    expect(resolveRunning(true, false, false)).toBe(true);
    expect(resolveRunning(false, true, true)).toBe(false);
  });

  it('falls back to the sessions.list snapshot before any status event', () => {
    expect(resolveRunning(null, true, false)).toBe(true);
    expect(resolveRunning(null, false, true)).toBe(false);
  });

  it('uses the stream heuristic only when neither event nor snapshot exists', () => {
    expect(resolveRunning(null, undefined, true)).toBe(true);
    expect(resolveRunning(null, undefined, false)).toBe(false);
  });
});

// Snapshot + delta background-hold resolution (fix: the Background state was delta-only and lost
// on session switch / reload / app restart — the sessions.list `backgroundRunning` snapshot now
// restores it, mirroring resolveRunning).
describe('resolveBackgroundRunning', () => {
  it('prefers the live status event over the snapshot', () => {
    expect(resolveBackgroundRunning(true, false)).toBe(true);
    expect(resolveBackgroundRunning(false, true)).toBe(false);
  });

  it('falls back to the sessions.list snapshot before any status event', () => {
    expect(resolveBackgroundRunning(null, true)).toBe(true);
    expect(resolveBackgroundRunning(null, false)).toBe(false);
  });

  it('is false when neither event nor snapshot exists (old servers)', () => {
    expect(resolveBackgroundRunning(null, undefined)).toBe(false);
  });
});

describe('resolveTurns', () => {
  it('prefers the live session.turn delta over the snapshot', () => {
    expect(resolveTurns(3, 8)).toBe(3);
    expect(resolveTurns(1, null)).toBe(1);
    expect(resolveTurns(0, 5)).toBe(0); // a real 0 delta still wins
  });

  it('falls back to the sessions.list numTurns snapshot before any delta', () => {
    expect(resolveTurns(null, 8)).toBe(8);
    expect(resolveTurns(null, 0)).toBe(0);
  });

  it('is null when neither a delta nor a snapshot exists', () => {
    expect(resolveTurns(null, null)).toBe(null);
    expect(resolveTurns(null, undefined)).toBe(null);
  });
});

describe('agent-sent file attachments (20a)', () => {
  const ATT = [{ name: 'r.pdf', path: 'workspace/outputs/s1/r.pdf', size: 2100, mimeType: 'application/pdf', type: 'file' as const }];

  it('carries attachments onto an assistant row', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        { type: 'user', text: 'send it', toolName: null, toolInput: null, ts: T, elapsedMs: null },
        { type: 'assistant', text: 'here', toolName: null, toolInput: null, ts: T, elapsedMs: 0, attachments: ATT },
      ] }]),
      [],
      { now: new Date(T) },
    );
    const assistant = rows.find((r) => r.kind === 'assistant') as { attachments?: unknown };
    expect(assistant.attachments).toEqual(ATT);
  });

  it('liveToMessage passes assistant attachments through the live tail', () => {
    const m = liveToMessage({ sessionId: 's1', role: 'assistant', text: '', ts: T, attachments: ATT } as LiveSessionMessage);
    expect(m.type).toBe('assistant');
    expect(m.attachments).toEqual(ATT);
  });
});

// ── Decision cards (send_decision) ──────────────────────────────────────────

describe('agent-announced decisions (send_decision)', () => {
  const decision = (actions: { action: 'approve' | 'explain' | 'revise'; message?: string; ts: string }[]) => ({
    id: 'ab12cd34', title: 'Use SQLite', decision: 'd', context: 'c', reasoning: 'r', actions,
  });

  it('carries decisions onto an assistant row (text may be empty)', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        { type: 'user', text: 'go', toolName: null, toolInput: null, ts: T, elapsedMs: null },
        { type: 'assistant', text: '', toolName: null, toolInput: null, ts: T, elapsedMs: 0, decisions: [decision([])] } as any,
      ] }]),
      [],
      { now: new Date(T) },
    );
    const assistant = rows.find((r) => r.kind === 'assistant') as { decisions?: unknown };
    expect(assistant.decisions).toEqual([decision([])]);
  });

  it('liveToMessage passes decisions through the live tail', () => {
    const m = liveToMessage({ sessionId: 's1', role: 'assistant', text: '', ts: T, decisions: [decision([])] } as LiveSessionMessage);
    expect(m.type).toBe('assistant');
    expect((m as { decisions?: unknown }).decisions).toEqual([decision([])]);
  });

  it('a refetched row with new actions dedupes against the live-tail original and wins', () => {
    // The transcript version (folded actions) is pushed FIRST; the stale live-tail copy (empty
    // actions) must collapse into it — msgKey keys on decision IDs, not the action logs.
    const acted = decision([{ action: 'approve', ts: T }]);
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        { type: 'assistant', text: '', toolName: null, toolInput: null, ts: T, elapsedMs: 0, decisions: [acted] } as any,
      ] }]),
      [{ sessionId: 's1', role: 'assistant', text: '', ts: T, decisions: [decision([])] } as LiveSessionMessage],
      { now: new Date(T) },
    );
    const assistants = rows.filter((r) => r.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect((assistants[0] as { decisions?: unknown }).decisions).toEqual([acted]);
  });
});

// ── Interaction entity rows (web-interactions-redesign) ─────────────────────

describe('interaction entity rows', () => {
  const detail = (status: 'pending' | 'approved') => ({
    id: 'req-1',
    kind: 'plan-approval' as const,
    status,
    payload: { planContent: '# P', planFilePath: null },
  });

  const mkTranscript = (status: 'pending' | 'approved'): SessionTranscript => ({
    sessionId: 's',
    turns: [{
      turnIndex: 0,
      messages: [
        { type: 'user', text: 'go', toolName: null, toolInput: null, ts: '2026-07-16T00:00:00.000Z', elapsedMs: null },
        { type: 'interaction', text: 'Plan', toolName: null, toolInput: null, ts: '2026-07-16T00:00:01.000Z', elapsedMs: null, subtype: `plan-${status}`, interaction: detail(status) as any },
      ],
    }],
  });

  it('carries the structured detail through to the interaction row', () => {
    const rows = buildTranscriptRows(mkTranscript('pending'), []);
    const row = rows.find((r) => r.kind === 'interaction');
    expect(row && row.kind === 'interaction' && row.detail?.id).toBe('req-1');
    expect(row && row.kind === 'interaction' && row.detail?.status).toBe('pending');
  });

  it('carries the row ts through (TTL countdown + HH:MM badges need it)', () => {
    const rows = buildTranscriptRows(mkTranscript('pending'), []);
    const row = rows.find((r) => r.kind === 'interaction');
    expect(row && row.kind === 'interaction' && row.ts).toBe('2026-07-16T00:00:01.000Z');
  });

  it('keys interaction rows by entity id so a status change replaces (never duplicates)', () => {
    // Same interaction appearing twice with different status/ts (e.g. transcript refetch race)
    // must collapse to ONE row with the first occurrence winning within a single build.
    const t = mkTranscript('approved');
    t.turns[0].messages.push({
      type: 'interaction', text: 'Plan approved', toolName: null, toolInput: null,
      ts: '2026-07-16T00:00:02.000Z', elapsedMs: null, subtype: 'plan-approved', interaction: detail('approved') as any,
    });
    const rows = buildTranscriptRows(t, []);
    expect(rows.filter((r) => r.kind === 'interaction').length).toBe(1);
  });
});

describe('message edit + rewind (desktop 23 / mobile 7)', () => {
  const twoTurns = tx([
    {
      turnIndex: 0,
      messages: [
        { type: 'user', text: 'first', toolName: null, toolInput: null, ts: T, elapsedMs: null },
        { type: 'assistant', text: 'r0', toolName: null, toolInput: null, ts: T, elapsedMs: 100 },
      ],
    },
    {
      turnIndex: 1,
      messages: [
        { type: 'user', text: 'second', toolName: null, toolInput: null, ts: T, elapsedMs: 100, edited: { originalText: 'second-orig', originalTs: T } } as never,
        { type: 'tool', text: null, toolName: 'Read', toolInput: 'x.ts', ts: T, elapsedMs: 100 },
        { type: 'tool', text: null, toolName: 'Bash', toolInput: 'ls', ts: T, elapsedMs: 100 },
        { type: 'assistant', text: 'r1', toolName: null, toolInput: null, ts: T, elapsedMs: 100 },
        { type: 'assistant', text: 'r2', toolName: null, toolInput: null, ts: T, elapsedMs: 100 },
      ],
    },
  ]);

  it('user rows carry their turnIndex (the rewind anchor)', () => {
    const rows = buildTranscriptRows(twoTurns, []);
    const users = rows.filter((r) => r.kind === 'user') as { turnIndex?: number }[];
    expect(users.map((u) => u.turnIndex)).toEqual([0, 1]);
  });

  it('user rows carry the edited marker (已编辑 badge + original card)', () => {
    const rows = buildTranscriptRows(twoTurns, []);
    const users = rows.filter((r) => r.kind === 'user') as { edited?: unknown }[];
    expect(users[0].edited).toBeUndefined();
    expect(users[1].edited).toEqual({ originalText: 'second-orig', originalTs: T });
  });

  it('live-tail user rows have no turnIndex (not editable until the transcript reconciles)', () => {
    const live: LiveSessionMessage[] = [{ sessionId: 's1', role: 'user', text: 'fresh', ts: '2026-07-07T07:43:00.000Z' }];
    const rows = buildTranscriptRows(tx([]), live);
    const user = rows.find((r) => r.kind === 'user') as { turnIndex?: number };
    expect(user.turnIndex).toBeUndefined();
  });

  it('rewindStats counts replies + tool calls after the edited user row', () => {
    const rows = buildTranscriptRows(twoTurns, []);
    const idx1 = rows.findIndex((r) => r.kind === 'user' && (r as { turnIndex?: number }).turnIndex === 1);
    expect(rewindStats(rows, idx1)).toEqual({ replies: 2, toolCalls: 2 });
    const idx0 = rows.findIndex((r) => r.kind === 'user' && (r as { turnIndex?: number }).turnIndex === 0);
    expect(rewindStats(rows, idx0)).toEqual({ replies: 3, toolCalls: 2 });
  });

  it('rewindStats on the last row → zeros', () => {
    const rows = buildTranscriptRows(twoTurns, []);
    expect(rewindStats(rows, rows.length - 1)).toEqual({ replies: 0, toolCalls: 0 });
  });
});

// ── Token-level streaming ────────────────────────────────────────────────────────────────────

describe('applyAssistantDelta — accumulating a block still being written', () => {
  const delta = (blockId: string, text: string, seq = 0) => ({ blockId, text, seq });

  it('starts a block from nothing', () => {
    expect(applyAssistantDelta(null, delta('msg_A:1', 'Tea '))).toEqual({ blockId: 'msg_A:1', text: 'Tea ', seq: 0 });
  });

  it('appends chunks of the same block in arrival order', () => {
    let s: StreamingBlock | null = null;
    s = applyAssistantDelta(s, delta('msg_A:1', 'Tea ', 0));
    s = applyAssistantDelta(s, delta('msg_A:1', 'begins ', 1));
    s = applyAssistantDelta(s, delta('msg_A:1', 'as a leaf.', 2));
    expect(s).toEqual({ blockId: 'msg_A:1', text: 'Tea begins as a leaf.', seq: 2 });
  });

  it('a new blockId replaces the previous block rather than concatenating across blocks', () => {
    const prev: StreamingBlock = { blockId: 'msg_A:1', text: 'first block' };
    expect(applyAssistantDelta(prev, delta('msg_A:3', 'second'))).toEqual({ blockId: 'msg_A:3', text: 'second', seq: 0 });
  });

  it('ignores malformed events instead of rendering a blank bubble', () => {
    const prev: StreamingBlock = { blockId: 'msg_A:1', text: 'kept' };
    expect(applyAssistantDelta(prev, { text: 'no id' } as never)).toBe(prev);
    expect(applyAssistantDelta(prev, { blockId: 'msg_A:1' } as never)).toBe(prev);
    expect(applyAssistantDelta(null, {} as never)).toBe(null);
  });
});

describe('endStreamingBlock — the authoritative message takes over', () => {
  const streaming: StreamingBlock = { blockId: 'msg_A:1', text: 'partial te' };

  it('clears the preview when the complete message of the SAME block arrives', () => {
    expect(endStreamingBlock(streaming, 'msg_A:1')).toBe(null);
  });

  it('clears it for a message carrying no blockId — never leave a ghost preview behind', () => {
    expect(endStreamingBlock(streaming, undefined)).toBe(null);
  });

  it('keeps a preview whose own block has not finalized yet', () => {
    expect(endStreamingBlock(streaming, 'msg_A:0')).toBe(streaming);
  });

  it('is a no-op when nothing is streaming', () => {
    expect(endStreamingBlock(null, 'msg_A:1')).toBe(null);
  });
});

describe('assistant preview handoff — final messages seal their block', () => {
  const delta = (blockId: string, text: string, seq = 0) => ({ blockId, text, seq });

  it('does not recreate a preview when the final message arrives before a late delta', () => {
    let state = initialAssistantPreviewState();
    state = applyAssistantPreviewDelta(state, delta('msg_A:1', 'Tea begins ', 0));
    state = finalizeAssistantPreview(state, 'msg_A:1');
    state = applyAssistantPreviewDelta(state, delta('msg_A:1', 'as a leaf.', 1));

    expect(state.active).toBeNull();
    expect(state.finalizedBlockIds).toContain('msg_A:1');
  });

  it('ignores a late delta even when this client saw the final before any preview chunk', () => {
    let state = finalizeAssistantPreview(initialAssistantPreviewState(), 'msg_A:1');
    state = applyAssistantPreviewDelta(state, delta('msg_A:1', 'last fragment', 4));
    expect(state.active).toBeNull();
  });

  it('still starts the next distinct assistant block', () => {
    let state = finalizeAssistantPreview(initialAssistantPreviewState(), 'msg_A:1');
    state = applyAssistantPreviewDelta(state, delta('msg_A:2', 'A new block', 0));
    expect(state.active).toEqual({ blockId: 'msg_A:2', text: 'A new block', seq: 0 });
  });

  it('produces one assistant row for the reported cross-SSE arrival order', () => {
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'assistant', text: 'Tea begins as a leaf.', ts: T },
    ];
    let state = finalizeAssistantPreview(initialAssistantPreviewState(), 'msg_A:1');
    state = applyAssistantPreviewDelta(state, delta('msg_A:1', 'as a leaf.', 1));
    const rows = buildTranscriptRows(tx([]), tail, { streamingText: state.active?.text ?? null });

    expect(rows.filter((row) => row.kind === 'assistant')).toHaveLength(1);
  });
});

describe('buildTranscriptRows — the live streaming row', () => {
  const oneTurn = tx([
    {
      turnIndex: 0,
      messages: [{ type: 'user', text: 'about tea?', toolName: null, toolInput: null, ts: T, elapsedMs: null }],
    },
  ]);

  it('appends the accumulating text as a streaming assistant row', () => {
    const rows = buildTranscriptRows(oneTurn, [], { streamingText: 'Tea begins as a' });
    const last = rows[rows.length - 1];
    expect(last).toEqual({ kind: 'assistant', text: 'Tea begins as a', streaming: true, preview: true, key: '1' });
  });

  it('adds no row when nothing is streaming', () => {
    const rows = buildTranscriptRows(oneTurn, []);
    expect(rows.some((r) => r.kind === 'assistant')).toBe(false);
  });

  it('adds no row for an empty accumulation (no blank bubble before the first chunk)', () => {
    const rows = buildTranscriptRows(oneTurn, [], { streamingText: '' });
    expect(rows.some((r) => r.kind === 'assistant')).toBe(false);
  });

  it('the complete message replaces the preview — one assistant row, not two', () => {
    // What the hook produces at handover: the message is in the live tail and streamingText is null.
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'assistant', text: 'Tea begins as a leaf.', ts: T },
    ];
    const rows = buildTranscriptRows(oneTurn, tail, { streamingText: null });
    const assistants = rows.filter((r) => r.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toEqual({ kind: 'assistant', text: 'Tea begins as a leaf.', streaming: false, ts: T, key: '1' });
  });

  it('the streaming row sits last, after any tool calls of the same turn', () => {
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'tool', text: '', toolName: 'Read', toolInput: 'a.ts', ts: T },
    ];
    const rows = buildTranscriptRows(oneTurn, tail, { streamingText: 'now answering' });
    expect(rows[rows.length - 2].kind).toBe('tools');
    expect(rows[rows.length - 1]).toEqual({ kind: 'assistant', text: 'now answering', streaming: true, preview: true, key: '2' });
  });
});

// ── `preview` — which row is the not-yet-authoritative one ──────────────────────────────────────
//
// The smooth reveal paces ONLY the live preview, so the row model has to say which row that is.
// `streaming` cannot answer it: the idle heuristic also flags the last COMPLETE assistant row for a
// few seconds after the last event, and pacing an already-final message would re-type text the user
// has read and leave an animation running after the turn went idle.

describe('buildTranscriptRows — preview marks only the in-flight block', () => {
  const oneTurn = tx([
    {
      turnIndex: 0,
      messages: [{ type: 'user', text: 'about tea?', toolName: null, toolInput: null, ts: T, elapsedMs: null }],
    },
  ]);

  it('never marks the authoritative message as the preview while the idle heuristic still says streaming', () => {
    // The handover instant: the complete message is in the live tail, the preview is retired, but
    // `streaming` stays true until the quiet gap elapses. That row must settle, not animate.
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'assistant', text: 'Tea begins as a leaf.', ts: T },
    ];
    const rows = buildTranscriptRows(oneTurn, tail, { streaming: true, streamingText: null });
    const assistants = rows.filter((r) => r.kind === 'assistant') as { streaming: boolean; preview?: boolean }[];
    expect(assistants).toHaveLength(1);
    expect(assistants[0].streaming).toBe(true);
    expect(assistants[0].preview).toBeUndefined();
  });
});

// ── A message the model has not read yet ────────────────────────────────────────────────────────
//
// Sending while a turn is running writes the message into the backend's stdin, which only QUEUES it
// there — the model may not read it for seconds, or until after the current turn's result. Until it
// does, the message is not part of the conversation and everything the agent is saying was said
// without it, so it is held out of the ordered stream and shown as a provisional row at the bottom.

describe('applyDelivered — a pending message entering the stream', () => {
  const pending: PendingUserMessage[] = [
    { ts: 'T-write-1', text: 'skip the rest' },
    { ts: 'T-write-2', text: 'and one more' },
  ];

  it('re-keys the acked message to the committed ts and hands it to the tail', () => {
    const out = applyDelivered(pending, { messageTs: 'T-write-1', committedTs: 'T-read-1' });
    expect(out.committed).toEqual({ sessionId: '', role: 'user', text: 'skip the rest', ts: 'T-read-1', attachments: undefined });
    expect(out.pending).toEqual([{ ts: 'T-write-2', text: 'and one more' }]);
  });

  it('carries the attachments across', () => {
    const att = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];
    const out = applyDelivered([{ ts: 'T1', text: 'look', attachments: att }], { messageTs: 'T1', committedTs: 'T2' });
    expect(out.committed?.attachments).toEqual(att);
  });

  it('ignores an ack for a message it is not holding', () => {
    const out = applyDelivered(pending, { messageTs: 'T-unknown', committedTs: 'T-read' });
    expect(out.committed).toBe(null);
    expect(out.pending).toBe(pending);
  });

  it('falls back to the pending key when the server sent no committed ts', () => {
    const out = applyDelivered(pending, { messageTs: 'T-write-1' });
    expect(out.committed?.ts).toBe('T-write-1');
  });

  it('leaves the other pending messages in send order', () => {
    const out = applyDelivered(pending, { messageTs: 'T-write-1', committedTs: 'T-read-1' });
    const out2 = applyDelivered(out.pending, { messageTs: 'T-write-2', committedTs: 'T-read-2' });
    expect(out2.pending).toEqual([]);
    expect(out2.committed?.ts).toBe('T-read-2');
  });

  it('uses stable pendingId before the legacy timestamp key, so identical timestamps stay independent', () => {
    const sameTs: PendingUserMessage[] = [
      { id: 'pin-1', ts: 'T-write', text: 'same' },
      { id: 'pin-2', ts: 'T-write', text: 'same' },
    ];
    const out = applyDelivered(sameTs, { pendingId: 'pin-2', messageTs: 'T-write', committedTs: 'T-read' });
    expect(out.pending).toEqual([{ id: 'pin-1', ts: 'T-write', text: 'same' }]);
    expect(out.committed?.ts).toBe('T-read');
  });
});

describe('reconcilePendingUserMessages — a lost ack must not strand a dimmed row', () => {
  const pending: PendingUserMessage[] = [{ ts: '2026-07-07T07:42:00.000Z', text: 'skip the rest' }];
  const withRecord = (ts: string, text: string): SessionTranscript =>
    tx([{ turnIndex: 0, messages: [{ type: 'user', text, toolName: null, toolInput: null, ts, elapsedMs: null }] }]);

  it('drops a pending message the refetched transcript already contains', () => {
    expect(reconcilePendingUserMessages(pending, withRecord('2026-07-07T07:42:06.000Z', 'skip the rest'))).toEqual([]);
  });

  it('keeps one the transcript does not have yet', () => {
    expect(reconcilePendingUserMessages(pending, withRecord('2026-07-07T07:42:06.000Z', 'something else'))).toBe(pending);
  });

  it('keeps it when the only matching record predates the send — that is an older, identical message', () => {
    expect(reconcilePendingUserMessages(pending, withRecord('2026-07-07T07:00:00.000Z', 'skip the rest'))).toBe(pending);
  });

  it('two identical sends need two records before both clear', () => {
    const twice: PendingUserMessage[] = [
      { ts: '2026-07-07T07:42:00.000Z', text: 'stop' },
      { ts: '2026-07-07T07:42:01.000Z', text: 'stop' },
    ];
    const one = reconcilePendingUserMessages(twice, withRecord('2026-07-07T07:42:06.000Z', 'stop'));
    expect(one).toHaveLength(1);
    expect(one[0].ts).toBe('2026-07-07T07:42:01.000Z');
  });

  it('returns the same list when nothing changed, so a refetch cannot loop the state', () => {
    expect(reconcilePendingUserMessages(pending, tx([]))).toBe(pending);
    expect(reconcilePendingUserMessages(pending, undefined)).toBe(pending);
    const empty: PendingUserMessage[] = [];
    expect(reconcilePendingUserMessages(empty, withRecord('2026-07-07T07:42:06.000Z', 'x'))).toBe(empty);
  });

  it('rehydrates pending rows from the authoritative transcript snapshot after reload/device switch', () => {
    const snapshot = {
      sessionId: 's1',
      turns: [],
      pendingUserMessages: [
        { id: 'pin-1', text: 'change direction', ts: '2026-07-07T08:00:00.000Z' },
        { id: 'pin-2', text: 'same text', ts: '2026-07-07T08:00:01.000Z' },
      ],
    } as any;
    expect(reconcilePendingUserMessages([], snapshot)).toEqual(snapshot.pendingUserMessages);
  });

  it('treats an explicit empty pending snapshot as authoritative after another device commits', () => {
    const local: PendingUserMessage[] = [{ id: 'pin-1', ts: '2026-07-07T08:00:00.000Z', text: 'change direction' }];
    const snapshot = { sessionId: 's1', turns: [], pendingUserMessages: [] } as any;
    expect(reconcilePendingUserMessages(local, snapshot)).toEqual([]);
  });

  it('does not resurrect a delivered id from a stale pending snapshot response', () => {
    const stale = {
      sessionId: 's1', turns: [],
      pendingUserMessages: [{ id: 'pin-1', text: 'change direction', ts: '2026-07-07T08:00:00.000Z' }],
    } as any;
    expect(reconcilePendingUserMessages([], stale, new Set(['pin-1']))).toEqual([]);
  });
});

describe('buildTranscriptRows — pending user rows are pinned to the bottom', () => {
  const oneTurn = tx([
    { turnIndex: 0, messages: [{ type: 'user', text: 'write the essay', toolName: null, toolInput: null, ts: T, elapsedMs: null }] },
  ]);

  it('renders below the live streaming preview — the agent has not read it yet', () => {
    const rows = buildTranscriptRows(oneTurn, [], {
      streamingText: 'A bicycle is',
      pendingUser: [{ ts: 'T-write', text: 'stop and say TEXT-INTERRUPTED' }],
    });
    expect(rows[rows.length - 2]).toEqual({ kind: 'assistant', text: 'A bicycle is', streaming: true, preview: true, key: '1' });
    expect(rows[rows.length - 1]).toEqual({ kind: 'user', text: 'stop and say TEXT-INTERRUPTED', pending: true, attachments: undefined, ts: 'T-write', key: '2' });
  });

  it('keeps two pending messages in send order among themselves', () => {
    const rows = buildTranscriptRows(oneTurn, [], {
      pendingUser: [{ ts: 'T1', text: 'first' }, { ts: 'T2', text: 'second' }],
    });
    expect(rows.slice(-2).map((r) => (r.kind === 'user' ? r.text : r.kind))).toEqual(['first', 'second']);
  });

  it('carries attachments and never a turnIndex — a pending row is not editable', () => {
    const att = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];
    const rows = buildTranscriptRows(oneTurn, [], { pendingUser: [{ ts: 'T1', text: 'look', attachments: att }] });
    const last = rows[rows.length - 1];
    expect(last.kind === 'user' && last.attachments).toEqual(att);
    expect(last.kind === 'user' && last.turnIndex).toBeUndefined();
  });

  it('adds no rows when nothing is pending', () => {
    expect(buildTranscriptRows(oneTurn, [], { pendingUser: [] })).toEqual(buildTranscriptRows(oneTurn, []));
  });

  it('dates a message sent on a new day as it is sent, so committing it keeps every row in place', () => {
    const now = new Date('2026-07-08T12:00:00.000Z');
    const sentTs = '2026-07-08T07:42:00.000Z';
    const sent = buildTranscriptRows(oneTurn, [], { now, pendingUser: [{ ts: sentTs, text: 'next day' }] });
    const read = buildTranscriptRows(oneTurn, [{ sessionId: 's1', role: 'user', text: 'next day', ts: sentTs }], { now });
    expect(sent.map((r) => r.kind)).toEqual(['divider', 'user', 'divider', 'user']);
    expect(read.map((r) => r.kind)).toEqual(sent.map((r) => r.kind));
    expect(sent[2]).toEqual(read[2]);
  });

  it('adds no divider before a message sent the same day', () => {
    const rows = buildTranscriptRows(oneTurn, [], { pendingUser: [{ ts: '2026-07-07T07:50:00.000Z', text: 'same day' }] });
    expect(rows.map((r) => r.kind)).toEqual(['divider', 'user', 'user']);
  });

  it('once committed, the message is an ordinary row above later output', () => {
    // What the hook produces at handover: out of `pendingUser`, into the tail under committedTs.
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'user', text: 'stop', ts: '2026-07-07T07:42:06.000Z' },
      { sessionId: 's1', role: 'assistant', text: 'TEXT-INTERRUPTED', ts: '2026-07-07T07:42:07.000Z' },
    ];
    const rows = buildTranscriptRows(oneTurn, tail, { pendingUser: [] });
    expect(rows.slice(-2)).toEqual([
      { kind: 'user', text: 'stop', attachments: undefined, ts: '2026-07-07T07:42:06.000Z', key: '1' },
      { kind: 'assistant', text: 'TEXT-INTERRUPTED', streaming: false, attachments: undefined, ts: '2026-07-07T07:42:07.000Z', key: '2' },
    ]);
  });
});

// ── system-authored user turns (resume / callbacks / background agent results) ──

describe('system-authored user turns', () => {
  const withOrigin = tx([
    {
      turnIndex: 0,
      messages: [
        { type: 'user', text: 'kick off the task', toolName: null, toolInput: null, ts: T, elapsedMs: null },
        { type: 'assistant', text: 'dispatched', toolName: null, toolInput: null, ts: T, elapsedMs: 10 },
      ],
    },
    {
      turnIndex: 1,
      messages: [
        {
          type: 'user', text: '<system-reminder>\n[Task done] #ab12 is complete.\n</system-reminder>',
          toolName: null, toolInput: null, ts: T, elapsedMs: null, systemOrigin: 'task-callback',
        },
      ],
    },
  ]);

  it('marks the row so the stream can draw a hint instead of a user bubble', () => {
    const rows = buildTranscriptRows(withOrigin, []);
    const users = rows.filter((r): r is Extract<ChatRow, { kind: 'user' }> => r.kind === 'user');
    expect(users[0].systemOrigin).toBeUndefined();
    expect(users[1].systemOrigin).toBe('task-callback');
    // It is still a real turn with a rewind anchor of its own — the row's presentation changes,
    // the transcript's structure does not.
    expect(users[1].turnIndex).toBe(1);
  });

  it('carries the mark onto a pending row, so a folded-in result never flashes as a bubble', () => {
    const rows = buildTranscriptRows(withOrigin, [], {
      pendingUser: [{ ts: 'T1', text: '[Background agent bg-1 — probe]', systemOrigin: 'agent-result' }],
    });
    const last = rows[rows.length - 1];
    expect(last.kind === 'user' && last.systemOrigin).toBe('agent-result');
    expect(last.kind === 'user' && last.pending).toBe(true);
  });

  it('carries the mark through the live tail', () => {
    const tail: LiveSessionMessage[] = [
      { sessionId: 's1', role: 'user', text: 'resume', ts: '2026-07-07T07:43:00.000Z', systemOrigin: 'resume' },
    ];
    const rows = buildTranscriptRows(withOrigin, tail);
    const last = rows[rows.length - 1];
    expect(last.kind === 'user' && last.systemOrigin).toBe('resume');
  });
});

// ── scheduled-run opening prompt (design 30c: the task prompt is a PLAIN user bubble) ──

describe('buildTranscriptRows stripScheduledPrefix', () => {
  const schedTx = () => tx([
    {
      turnIndex: 0,
      messages: [
        { type: 'user', text: '[Scheduled Task] Scan arXiv for new papers', toolName: null, toolInput: null, ts: T, elapsedMs: null },
        { type: 'assistant', text: 'found 3', toolName: null, toolInput: null, ts: T, elapsedMs: 1000 },
      ],
    },
    {
      turnIndex: 1,
      messages: [
        { type: 'user', text: 'follow up please', toolName: null, toolInput: null, ts: T, elapsedMs: null },
      ],
    },
  ]);

  it('strips the [Scheduled Task] prefix off the first user row but keeps it a user bubble', () => {
    const rows = buildTranscriptRows(schedTx(), [], { stripScheduledPrefix: true });
    expect(rows[1]).toEqual({ kind: 'user', text: 'Scan arXiv for new papers', turnIndex: 0, ts: T, key: '0' });
    expect(rows.filter((r) => r.kind === 'user').map((r) => (r as any).text))
      .toEqual(['Scan arXiv for new papers', 'follow up please']);
  });

  it('does nothing without the option (manual sessions keep the raw text)', () => {
    const rows = buildTranscriptRows(schedTx(), []);
    expect(rows[1]).toEqual(expect.objectContaining({ kind: 'user', text: '[Scheduled Task] Scan arXiv for new papers' }));
  });

  it('strips the prefix off a fired prompt and keeps its scheduled origin', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{ type: 'user', text: '[Scheduled Task] Scan arXiv', systemOrigin: 'scheduled', toolName: null, toolInput: null, ts: T, elapsedMs: null }] }]),
      [],
      { stripScheduledPrefix: true },
    );
    expect(rows[1]).toEqual({ kind: 'user', text: 'Scan arXiv', systemOrigin: 'scheduled', turnIndex: 0, ts: T, key: '0' });
  });

  it('leaves a first user row without the prefix untouched', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [{ type: 'user', text: 'plain start', toolName: null, toolInput: null, ts: T, elapsedMs: null }] }]),
      [],
      { stripScheduledPrefix: true },
    );
    expect(rows[1]).toEqual({ kind: 'user', text: 'plain start', turnIndex: 0, ts: T, key: '0' });
  });

  it('never strips the prefix off a later user row (only the opening prompt is the fire payload)', () => {
    const rows = buildTranscriptRows(
      tx([
        { turnIndex: 0, messages: [{ type: 'user', text: 'plain start', toolName: null, toolInput: null, ts: T, elapsedMs: null }] },
        { turnIndex: 1, messages: [{ type: 'user', text: '[Scheduled Task] quoted later', toolName: null, toolInput: null, ts: T, elapsedMs: null }] },
      ]),
      [],
      { stripScheduledPrefix: true },
    );
    expect(rows.filter((r) => r.kind === 'user').map((r) => (r as any).text))
      .toEqual(['plain start', '[Scheduled Task] quoted later']);
  });
});

describe('buildTranscriptRows — native subagent grouping', () => {
  const msg = (o: Partial<Parameters<typeof buildTranscriptRows>[0]['turns'][0]['messages'][0]> & { type: 'user' | 'assistant' | 'tool' }) =>
    ({ text: null, toolName: null, toolInput: null, ts: T, elapsedMs: null, ...o }) as any;

  it('seals a block the backend reported ended, even while the session is live', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'probe', subagentId: 'tu_bg' }),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'a.ts', subagentId: 'tu_bg' }),
        msg({ type: 'assistant', text: '', subagentId: 'tu_bg', subagentEnded: 'completed' }),
      ] }]),
      [],
      { running: true },
    );
    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.status).toBe('done');
    // The state correction carries no prose, so it must not add a row inside the card.
    expect(block.children.filter((c) => c.kind === 'assistant')).toHaveLength(0);
  });

  it('keeps a killed block sealed when the subagent emits nothing further', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'probe', subagentId: 'tu_bg' }),
        msg({ type: 'assistant', text: '', subagentId: 'tu_bg', subagentEnded: 'killed' }),
        // A killed subagent gets no notification and no closing main-agent row; without the
        // backend signal this block would spin forever.
        msg({ type: 'tool', toolName: 'Read', toolInput: 'b.ts', subagentId: 'tu_bg' }),
      ] }]),
      [],
      { running: true },
    );
    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.status).toBe('done');
  });

  it('builds one card per structured spawn and preserves complete multiline prompts', () => {
    const first = 'Inspect desktop.\n\n' + 'A'.repeat(180);
    const second = 'Inspect mobile.\nKeep formatting.';
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({
          type: 'tool', toolName: 'agent', toolInput: '[batch]',
          subagentSpawns: [
            { id: 'tu_batch#0', type: 'explore', description: 'desktop', prompt: first },
            { id: 'tu_batch#1', type: 'reviewer', description: 'mobile', prompt: second },
          ],
        } as any),
        msg({ type: 'assistant', text: 'desktop notes', subagentId: 'tu_batch#0', subagentDescription: 'desktop exact' }),
        msg({ type: 'assistant', text: 'mobile notes', subagentId: 'tu_batch#1' }),
      ] }]),
      [],
    );

    const blocks = rows.filter((row) => row.kind === 'subagent') as Array<Extract<ChatRow, { kind: 'subagent' }>>;
    expect(blocks.map((block) => block.id)).toEqual(['tu_batch#0', 'tu_batch#1']);
    expect(blocks.map((block) => block.prompt)).toEqual([first, second]);
    expect(blocks[0].description).toBe('desktop exact');
    expect(rows.some((row) => row.kind === 'tools')).toBe(false);
  });

  it('uses a chain child runtime prompt without dropping the same child row', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({
          type: 'assistant', text: 'chain child notes', subagentId: 'tu_chain#1',
          subagentDescription: 'second child',
          subagentSpawns: [{
            id: 'tu_chain#1', type: 'explore', description: 'second child',
            prompt: 'Use the actual previous result now',
          }],
        } as any),
      ] }]),
      [],
    );
    const block = rows.find((row) => row.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.prompt).toBe('Use the actual previous result now');
    expect(block.children).toMatchObject([{ kind: 'assistant', text: 'chain child notes' }]);
  });

  it('keeps a subagent tool run merged across a calendar-day boundary', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({
          type: 'tool', toolName: 'agent', toolInput: 'survey', ts: '2026-07-06T09:00:00.000Z',
          subagentSpawns: [{ id: 'tu_day', type: 'explore', description: 'survey', prompt: 'survey' }],
        } as any),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'a.ts', subagentId: 'tu_day', ts: '2026-07-06T10:00:00.000Z' }),
        msg({ type: 'tool', toolName: 'Bash', toolInput: 'test', subagentId: 'tu_day', ts: '2026-07-07T10:00:00.000Z' }),
      ] }]),
      [],
    );
    const block = rows.find((row) => row.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.children).toHaveLength(1);
    expect(block.children[0]).toMatchObject({
      kind: 'tools',
      count: 2,
      calls: [{ kind: 'Read', input: 'a.ts' }, { kind: 'Bash', input: 'test' }],
    });
  });

  it('takes the model from the first subagent row that reports one, not from the anchor', () => {
    // The CLI ships no `subagent_model`; the model is `message.model` off the subagent's own
    // messages, so the spawning call — which happens before the subagent has answered — cannot
    // know it. It must fill in later, exactly like agentType and description do.
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_m' }),
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_m', subagentType: 'explore', subagentModel: 'claude-haiku-4-5-20260101' }),
        msg({ type: 'assistant', text: 'notes', subagentId: 'tu_m', subagentModel: 'claude-sonnet-4-6' }),
      ] }]),
      [],
    );
    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    // First reporter wins — a later row must not relabel work already attributed.
    expect(block.model).toBe('claude-haiku-4-5-20260101');
  });

  it('marks a clean subagent from its rows, its live rows or its summary', () => {
    const fromRows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'tool', toolName: 'agent', toolInput: 'survey', subagentSpawns: [{ id: 'c1', type: 'explore', description: 'survey', prompt: 'p' }] } as any),
        msg({ type: 'assistant', text: 'notes', subagentId: 'c1', subagentClean: true }),
        msg({ type: 'tool', toolName: 'agent', toolInput: 'other', subagentSpawns: [{ id: 'c2', type: 'explore', description: 'other', prompt: 'p' }] } as any),
        msg({ type: 'assistant', text: 'notes', subagentId: 'c2' }),
      ] }]),
      [{ sessionId: 's', role: 'assistant', text: 'live', subagentId: 'c3', subagentClean: true, ts: '2026-08-01T01:00:00.000Z' }],
    );
    const blocks = fromRows.filter((r) => r.kind === 'subagent') as Array<Extract<ChatRow, { kind: 'subagent' }>>;
    expect(blocks.map((b) => [b.id, b.clean ?? false])).toEqual([['c1', true], ['c2', false], ['c3', true]]);

    const fromSummary = buildTranscriptRows(
      {
        sessionId: 's-clean',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'tool', toolName: 'agent', toolInput: 'survey', subagentSpawns: [{ id: 'c1', type: 'explore', description: 'survey', prompt: 'p' }] } as any),
        ] }],
        subagentSummaries: [{ id: 'c1', toolCount: 1, hasDetails: true, structurallyOpen: false, status: 'completed', clean: true }],
      },
      [],
    );
    expect(fromSummary.find((r) => r.kind === 'subagent')).toMatchObject({ id: 'c1', clean: true });
  });

  it('leaves the model null while only the anchor is known', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_n' }),
      ] }]),
      [],
    );
    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.model).toBeNull();
  });

  it('keeps the block running through a quiet gap that clears the streaming flag', () => {
    // `streaming` is a 2.5s quiet-gap timer, so it drops between events INSIDE a live turn. Deriving
    // the block's state from it made the badge blink on and off for the whole run; `running` is the
    // session's real execution state and does not flicker.
    const turns = [{ turnIndex: 0, messages: [
      msg({ type: 'user', text: 'go' }),
      msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_q' }),
      msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_q' }),
    ] }];
    const quiet = buildTranscriptRows(tx(turns), [], { streaming: false, running: true });
    expect((quiet.find((r) => r.kind === 'subagent') as any).status).toBe('running');

    // Once the session is no longer executing the block settles, regardless of the timer.
    const settled = buildTranscriptRows(tx(turns), [], { streaming: true, running: false });
    expect((settled.find((r) => r.kind === 'subagent') as any).status).toBe('done');
  });

  it('keeps a backgrounded subagent running while the main agent works alongside it', () => {
    // `run_in_background` lets the main agent keep calling tools while the subagent runs, so its
    // rows interleave. The block must reopen rather than freeze at 'done' or split in two.
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_bg' }),
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_bg' }),
        msg({ type: 'tool', toolName: 'Bash', toolInput: 'main-agent work' }),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'y', subagentId: 'tu_bg' }),
      ] }]),
      [],
      { running: true },
    );
    const blocks = rows.filter((r) => r.kind === 'subagent') as Array<Extract<ChatRow, { kind: 'subagent' }>>;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].status).toBe('running');
    expect(blocks[0].toolCount).toBe(2);
  });

  it('does not let the main agent\'s next row close a background child that is still producing', () => {
    // The blocking-batch premise behind that sweep — the model cannot act until every Task it
    // issued returned — is exactly what `run_in_background` breaks. Live rows the fetched
    // transcript does not have yet are the proof, and they must outrank the main agent's row even
    // when that row is the most recent thing in the session.
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_bg' }),
      ] }]),
      [
        {
          sessionId: 's1', role: 'tool', text: '', toolName: 'Grep', toolInput: 'x',
          subagentId: 'tu_bg', ts: '2026-08-01T01:00:00.000Z',
        },
        {
          sessionId: 's1', role: 'tool', text: '', toolName: 'Bash', toolInput: 'main-agent work',
          ts: '2026-08-01T01:00:01.000Z',
        },
      ],
      { running: true },
    );

    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.status).toBe('running');
  });

  it('still closes a background child\'s block once the session itself goes idle', () => {
    // The other authority: whatever the child last looked like, an idle session is running nothing.
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'survey', subagentId: 'tu_bg' }),
      ] }]),
      [{
        sessionId: 's1', role: 'tool', text: '', toolName: 'Grep', toolInput: 'x',
        subagentId: 'tu_bg', ts: '2026-08-01T01:00:00.000Z',
      }],
      { running: false },
    );

    const block = rows.find((r) => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.status).toBe('done');
  });

  it('folds a subagent\'s work into a block anchored at the spawning call', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'main.ts' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'map the event flow', subagentId: 'tu_a' }),
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_a', subagentType: 'explore', subagentDescription: 'map the event flow' }),
        msg({ type: 'assistant', text: 'child notes', subagentId: 'tu_a', subagentType: 'explore' }),
        msg({ type: 'assistant', text: 'main answer' }),
      ] }]),
      [],
    );
    const kinds = rows.map(r => r.kind);
    // The main agent's own Read stays at the top level; the Task chip becomes the block.
    expect(kinds).toEqual(['divider', 'user', 'tools', 'subagent', 'assistant']);

    const block = rows[3] as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.id).toBe('tu_a');
    expect(block.agentType).toBe('explore');
    expect(block.description).toBe('map the event flow');
    expect(block.toolCount).toBe(1);
    // A main-agent row after the batch proves the subagents returned.
    expect(block.status).toBe('done');
    // The child's own rows live inside the block, never in the main stream.
    expect(block.children.map(r => r.kind)).toEqual(['tools', 'assistant']);
    expect((rows[2] as any).calls.map((c: any) => c.kind)).toEqual(['Read']);
  });

  it('keeps parallel subagents in separate blocks while their rows interleave', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'tool', toolName: 'Task', toolInput: 'first', subagentId: 'tu_a' }),
        msg({ type: 'tool', toolName: 'Task', toolInput: 'second', subagentId: 'tu_b' }),
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_a' }),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'y', subagentId: 'tu_b' }),
        msg({ type: 'tool', toolName: 'Read', toolInput: 'z', subagentId: 'tu_a' }),
      ] }]),
      [],
    );
    const blocks = rows.filter(r => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>[];
    expect(blocks.map(b => b.id)).toEqual(['tu_a', 'tu_b']);
    expect(blocks[0].toolCount).toBe(2);
    expect(blocks[1].toolCount).toBe(1);
    // A second Task in the same batch must not close the first block.
    expect(blocks[0].status).toBe('done');
  });

  it('collapses anonymous sidechain rows into one unnamed block', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'sidechain' }),
        msg({ type: 'assistant', text: 'notes', subagentId: 'sidechain' }),
      ] }]),
      [],
    );
    const blocks = rows.filter(r => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>[];
    expect(blocks.length).toBe(1);
    expect(blocks[0].agentType).toBeNull();
    expect(blocks[0].description).toBeNull();
  });

  it('leaves a block running while the session is still streaming', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'tool', toolName: 'Task', toolInput: 'go look', subagentId: 'tu_a' }),
        msg({ type: 'tool', toolName: 'Grep', toolInput: 'x', subagentId: 'tu_a' }),
      ] }]),
      [],
      { streaming: true },
    );
    const block = rows.find(r => r.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(block.status).toBe('running');
  });

  it('uses compact summaries as the card authority and keeps compact child anchors out of children', () => {
    const rows = buildTranscriptRows(
      {
        sessionId: 's-compact',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'user', text: 'go' }),
          msg({
            type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
            subagentSpawns: [{ id: 'child-1', type: 'explore', description: 'Prompt label', prompt: 'Inspect renderers thoroughly.' }],
          } as any),
          msg({
            type: 'assistant', text: 'delegate deeper', subagentId: 'child-1',
            subagentDescription: 'event label should lose',
            subagentSpawns: [{ id: 'grand-1', type: 'review', description: 'Grand prompt', prompt: 'Review notes carefully.' }],
          } as any),
          msg({ type: 'assistant', text: 'main resumes' }),
        ] }],
        subagentSummaries: [
          {
            id: 'child-1', type: 'explore', description: 'Summary label', model: 'claude-sonnet',
            toolCount: 2, hasDetails: true, structurallyOpen: true,
          },
          {
            id: 'grand-1', type: 'review', description: 'Grand summary', model: 'pi-small',
            toolCount: 0, hasDetails: false, structurallyOpen: false,
          },
        ],
      },
      [],
      { running: true },
    );

    const blocks = rows.filter((row) => row.kind === 'subagent') as Array<Extract<ChatRow, { kind: 'subagent' }>>;
    expect(blocks.map((block) => block.id)).toEqual(['child-1', 'grand-1']);
    expect(blocks[0]).toMatchObject({
      description: 'Summary label',
      prompt: 'Inspect renderers thoroughly.',
      model: 'claude-sonnet',
      toolCount: 2,
      status: 'running',
      hasDetails: true,
      detailMode: 'lazy',
      children: [],
    });
    expect(blocks[1]).toMatchObject({
      description: 'Grand summary',
      prompt: 'Review notes carefully.',
      model: 'pi-small',
      status: 'done',
      hasDetails: false,
      detailMode: 'lazy',
      children: [],
    });
    expect(rows.some((row) => row.kind === 'assistant' && row.text === 'delegate deeper')).toBe(false);
  });

  it('keeps a finalized live child row as temporary compact-card detail', () => {
    const rows = buildTranscriptRows(
      {
        sessionId: 's-compact-live',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'user', text: 'go' }),
          msg({
            type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
            subagentSpawns: [{ id: 'child-1', type: 'explore', description: 'Inspect', prompt: 'Inspect.' }],
          } as any),
        ] }],
        subagentSummaries: [{
          id: 'child-1', type: 'explore', description: 'Inspect', model: 'pi-small',
          toolCount: 1, hasDetails: true, structurallyOpen: true,
        }],
      },
      [{
        sessionId: 's-compact-live', role: 'assistant', text: 'fresh child result',
        subagentId: 'child-1', ts: '2026-08-01T01:00:00.000Z',
      }],
      { running: true },
    );

    const child = rows.find((row) => row.kind === 'subagent' && row.id === 'child-1') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(child.children).toMatchObject([{ kind: 'assistant', text: 'fresh child result' }]);
    expect(child.toolCount).toBe(1);
  });

  it('does not let a stale summary close a subagent whose live rows are still arriving', () => {
    // The transcript refetch that produced this summary raced the events still coming in: the
    // snapshot says the child is finished, the live tail proves it is not.
    const rows = buildTranscriptRows(
      {
        sessionId: 's-compact-stale',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'user', text: 'go' }),
          msg({
            type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
            subagentSpawns: [{ id: 'child-1', type: 'explore', description: 'Inspect', prompt: 'Inspect.' }],
          } as any),
        ] }],
        subagentSummaries: [{
          id: 'child-1', type: 'explore', description: 'Inspect', model: 'pi-small',
          toolCount: 1, hasDetails: true, structurallyOpen: false,
        }],
      },
      [{
        sessionId: 's-compact-stale', role: 'tool', text: '', toolName: 'Grep', toolInput: 'x',
        subagentId: 'child-1', ts: '2026-08-01T01:00:00.000Z',
      }],
      { running: true },
    );

    const child = rows.find((row) => row.kind === 'subagent' && row.id === 'child-1') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(child.status).toBe('running');
  });

  it.each(['running', 'completed', 'failed', 'killed'] as const)(
    'explicit %s survives human/main rows, parent idle, and stale live output', (status) => {
      const transcript: SessionTranscript = {
        sessionId: 'authority', turns: [{ turnIndex: 0, messages: [
          msg({ type: 'tool', toolName: 'Agent', subagentId: 'child' }),
          msg({ type: 'user', text: 'sibling result', systemOrigin: 'agent-result' }),
          msg({ type: 'user', text: 'question' }),
          msg({ type: 'assistant', text: 'parent reply' }),
        ] }],
        subagentSummaries: [{ id: 'child', toolCount: 1, hasDetails: true, structurallyOpen: false, status }],
      };
      const late: LiveSessionMessage = {
        sessionId: 'authority', role: 'tool', text: '', toolName: 'Read', subagentId: 'child', ts: '2026-08-01T02:00:00Z',
      };
      for (const running of [false, true]) {
        for (const tail of [[], [late]]) {
          const child = buildTranscriptRows(transcript, tail, { running }).find(row => row.kind === 'subagent');
          expect(child).toMatchObject({ status: status === 'running' ? 'running' : 'done' });
        }
      }
    },
  );

  it('an end before the anchor beats runtime running and late output', () => {
    const transcript: SessionTranscript = {
      sessionId: 'authority', turns: [],
      subagentSummaries: [{ id: 'child', toolCount: 0, hasDetails: false, structurallyOpen: true, status: 'running' }],
    };
    const rows = buildTranscriptRows(transcript, [
      { sessionId: 'authority', role: 'assistant', text: '', subagentId: 'child', subagentEnded: 'killed', ts: '2026-08-01T02:00:00Z' },
      { sessionId: 'authority', role: 'tool', text: '', toolName: 'Read', subagentId: 'child', ts: '2026-08-01T02:00:01Z' },
    ], { running: true });
    expect(rows.find(row => row.kind === 'subagent')).toMatchObject({ status: 'done' });
  });

  it('lets a reported end close a subagent even while its live rows are in the tail', () => {
    const rows = buildTranscriptRows(
      {
        sessionId: 's-compact-ended',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'user', text: 'go' }),
          msg({
            type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
            subagentSpawns: [{ id: 'child-1', type: 'explore', description: 'Inspect', prompt: 'Inspect.' }],
          } as any),
        ] }],
        subagentSummaries: [{
          id: 'child-1', type: 'explore', description: 'Inspect', model: 'pi-small',
          toolCount: 1, hasDetails: true, structurallyOpen: true,
        }],
      },
      [
        {
          sessionId: 's-compact-ended', role: 'tool', text: '', toolName: 'Grep', toolInput: 'x',
          subagentId: 'child-1', ts: '2026-08-01T01:00:00.000Z',
        },
        {
          sessionId: 's-compact-ended', role: 'assistant', text: '',
          subagentId: 'child-1', subagentEnded: 'completed', ts: '2026-08-01T01:00:01.000Z',
        },
      ],
      { running: true },
    );

    const child = rows.find((row) => row.kind === 'subagent' && row.id === 'child-1') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(child.status).toBe('done');
  });

  it('seals both children of a batch that settle in the same millisecond', () => {
    // The end rows carry no text and no tool name, so before they were keyed on the block they
    // seal, two simultaneous ends deduped into one and the second child kept spinning.
    const rows = buildTranscriptRows(
      {
        sessionId: 's-compact-tie',
        turns: [{ turnIndex: 0, messages: [
          msg({ type: 'user', text: 'go' }),
          msg({
            type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
            subagentSpawns: [
              { id: 'child-0', type: 'explore', description: 'A', prompt: 'A.' },
              { id: 'child-1', type: 'explore', description: 'B', prompt: 'B.' },
            ],
          } as any),
        ] }],
        subagentSummaries: [
          { id: 'child-0', type: 'explore', description: 'A', toolCount: 0, hasDetails: true, structurallyOpen: true },
          { id: 'child-1', type: 'explore', description: 'B', toolCount: 0, hasDetails: true, structurallyOpen: true },
        ],
      },
      [
        {
          sessionId: 's-compact-tie', role: 'assistant', text: '',
          subagentId: 'child-0', subagentEnded: 'completed', ts: '2026-08-01T01:00:01.000Z',
        },
        {
          sessionId: 's-compact-tie', role: 'assistant', text: '',
          subagentId: 'child-1', subagentEnded: 'failed', ts: '2026-08-01T01:00:01.000Z',
        },
      ],
      { running: true },
    );

    const blocks = rows.filter((row) => row.kind === 'subagent') as Extract<ChatRow, { kind: 'subagent' }>[];
    expect(blocks.map((block) => [block.id, block.status])).toEqual([
      ['child-0', 'done'], ['child-1', 'done'],
    ]);
  });

  it('keeps the old embedded-child behavior when no compact summaries are present', () => {
    const rows = buildTranscriptRows(
      tx([{ turnIndex: 0, messages: [
        msg({ type: 'user', text: 'go' }),
        msg({
          type: 'tool', toolName: 'agent', toolInput: 'Inspect renderers',
          subagentSpawns: [{ id: 'child-1', type: 'explore', description: 'Prompt label', prompt: 'Inspect renderers thoroughly.' }],
        } as any),
        msg({
          type: 'assistant', text: 'delegate deeper', subagentId: 'child-1',
          subagentDescription: 'event label wins',
          subagentSpawns: [{ id: 'grand-1', type: 'review', description: 'Grand prompt', prompt: 'Review notes carefully.' }],
        } as any),
      ] }]),
      [],
      { running: true },
    );

    const child = rows.find((row) => row.kind === 'subagent' && row.id === 'child-1') as Extract<ChatRow, { kind: 'subagent' }>;
    expect(child).toMatchObject({
      description: 'event label wins',
      prompt: 'Inspect renderers thoroughly.',
    });
    expect(child.detailMode).toBeUndefined();
    expect(child.children).toMatchObject([{ kind: 'assistant', text: 'delegate deeper' }]);
  });

  it('carries subagent fields from a live session.message', () => {
    const live: LiveSessionMessage = {
      sessionId: 's1', role: 'assistant', text: 'notes', ts: T,
      subagentId: 'tu_a', subagentType: 'explore', subagentDescription: 'map it',
    };
    expect(liveToMessage(live)).toMatchObject({
      subagentId: 'tu_a', subagentType: 'explore', subagentDescription: 'map it',
    });
  });

  it('carries structured spawns from a live session.message', () => {
    const subagentSpawns = [{ id: 'tu_a', description: 'map it', prompt: 'full\nprompt' }];
    const live: LiveSessionMessage = {
      sessionId: 's1', role: 'tool', text: '', toolName: 'Agent', toolInput: 'map it', ts: T,
      subagentSpawns,
    };
    expect(liveToMessage(live).subagentSpawns).toEqual(subagentSpawns);
  });
});

describe('localized time labels', () => {
  it('formats day dividers in caps in the UI language', () => {
    const now = new Date(2026, 8, 26, 12, 0);
    const old = new Date(2026, 8, 24, 9, 5).toISOString();
    expect(capsDayDivider('en')(old, now)).toBe('SEP 24 09:05');
    expect(capsDayDivider('en')(new Date(2026, 8, 26, 9, 5).toISOString(), now)).toBe('TODAY 09:05');
    expect(capsDayDivider('zh')(old, now)).toBe('9月24日 09:05');
    expect(capsDayDivider('zh')(new Date(2026, 8, 25, 9, 5).toISOString(), now)).toBe('昨天 09:05');
  });
});

describe('systemOriginLabel team origins', () => {
  it('names each team origin in both languages', () => {
    expect(systemOriginLabel('team-lead', en)).toBe('From lead session');
    expect(systemOriginLabel('worker-result', en)).toBe('Worker report');
    expect(systemOriginLabel('worker-question', en)).toBe('Worker request');
    expect(systemOriginLabel('team-lead', zh)).toBe('来自主会话');
    expect(systemOriginLabel('worker-result', zh)).toBe('Worker 汇报');
    expect(systemOriginLabel('worker-question', zh)).toBe('Worker 请求');
  });
});

describe('systemOriginLabel scheduled origin', () => {
  it('names a fired schedule prompt in both languages', () => {
    expect(systemOriginLabel('scheduled', en)).toBe('Scheduled task');
    expect(systemOriginLabel('scheduled', zh)).toBe('定时任务');
  });
});

describe('team origin display', () => {
  it('bubbles a lead message, expands worker reports and requests, and hints the rest', () => {
    expect(systemOriginDisplay('team-lead')).toBe('bubble');
    expect(systemOriginDisplay('scheduled')).toBe('bubble');
    expect(systemOriginDisplay('worker-result')).toBe('expandable');
    expect(systemOriginDisplay('worker-question')).toBe('expandable');
    expect(systemOriginDisplay('agent-result')).toBe('hint');
    expect(systemOriginDisplay('resume')).toBe('hint');
    expect(systemOriginDisplay('deferred')).toBe('expandable');
  });

  const held = (...events: string[]): string => [
    '[Deferred delivery b6c2] Queued historical events, not newly issued instructions. Original send times and order are preserved:',
    '', events.join('\n\n'),
  ].join('\n');
  const monitorEvent = [
    '[monitor · delivery:monitor:mon_1:wake:0 · created 2026-12-01, 21:15:04 GMT-7 · queued 2159s]',
    '<system-reminder>', '[Monitor] "gateway check" (mon_1) ended: the command exited with code 0.',
    '<monitor-output>', '21:09 check: FAIL', '</monitor-output>', '</system-reminder>',
  ].join('\n');
  const workerEvent = '[worker-result · delivery:w1 · created 2026-12-01, 21:20:00 GMT-7 · queued 1800s]\n[Worker atlas · completed]\n\nDone.';

  it('shows each held report under its source and time, without the batch header or envelopes', () => {
    expect(systemOriginBody(held(monitorEvent, workerEvent), 'deferred', en)).toBe([
      '**Monitor** · 2026-12-01, 21:15:04 GMT-7', '',
      '[Monitor] "gateway check" (mon_1) ended: the command exited with code 0.', '21:09 check: FAIL', '',
      '**Worker report** · 2026-12-01, 21:20:00 GMT-7', '', '[Worker atlas · completed]', '', 'Done.',
    ].join('\n'));
  });

  it('summarizes one held report by its first line, and several by what they were', () => {
    expect(systemOriginSummary(held(monitorEvent), 80, 'deferred', en))
      .toBe('[Monitor] "gateway check" (mon_1) ended: the command exited with code 0.');
    expect(systemOriginSummary(held(monitorEvent, monitorEvent, workerEvent), 80, 'deferred', en)).toBe('Monitor ×2 · Worker report');
  });

  it('reads a held batch an older server tagged as a resume as held reports', () => {
    const msg = (text: string) => ({ type: 'user' as const, text, toolName: null, toolInput: null, ts: T, elapsedMs: null, systemOrigin: 'resume' as const });
    const rows = buildTranscriptRows(tx([
      { turnIndex: 0, messages: [msg(held(monitorEvent))] },
      { turnIndex: 1, messages: [msg('Continue the task.')] },
    ]), []);
    const origins = rows.flatMap((row) => (row.kind === 'user' ? [row.systemOrigin] : []));
    expect(origins).toEqual(['deferred', 'resume']);
  });

  it('strips the reminder envelope from the expandable body', () => {
    expect(systemOriginBody('<system-reminder>\nline one\n\nline two\n</system-reminder>')).toBe('line one\n\nline two');
    expect(systemOriginBody('<system-reminder>\n</system-reminder>')).toBe('');
  });

  it('drops the unread routine updates a worker message ends with', () => {
    const text = '<system-reminder>\n[Worker atlas · completed]\n\nDone.\n\n[Unread routine updates]\natlas 10:05 still waiting\n</system-reminder>';
    expect(systemOriginBody(text)).toBe('[Worker atlas · completed]\n\nDone.');
    expect(systemOriginBody('Done.\nSee [Unread routine updates] below')).toBe('Done.\nSee [Unread routine updates] below');
  });

  it('starts a new copy turn at a lead message, but not at a worker report', () => {
    const rows: ChatRow[] = [
      { kind: 'user', text: 'go' },
      { kind: 'assistant', text: 'first', streaming: false },
      { kind: 'user', text: 'next step', systemOrigin: 'team-lead' },
      { kind: 'assistant', text: 'second', streaming: false },
      { kind: 'user', text: 'done', systemOrigin: 'worker-result' },
    ];
    expect([...assistantTurnCopyTargets(rows).entries()]).toEqual([[1, 'first'], [4, 'second']]);
  });
});
