import { test, vi, expect } from 'vitest';
import assert from 'node:assert/strict';

import {
  createTranscriptSink, type TranscriptSinkDeps,
} from '../../src/orchestration/transcript-sink.js';
import type { ToolUseSubagent } from '../../src/agent-adapter/normalize/event-types.js';
import { openedText } from '../../src/domain/mcp/tools/ui-board.js';
import type { ChatNoticeLevel, NoticeAction, TodoSnapshot } from '../../src/core/types/agent-types.js';

const SESSION = 'sess-sink-1';
const CHANNEL = 'web:sess-sink-1';
const NAME = 'cortex-sink';

const subagent: ToolUseSubagent = {
  parentToolUseId: 'toolu_parent',
  type: 'explore',
  description: 'scout',
  prompt: 'look around',
  model: 'sonnet',
};

const snapshot: TodoSnapshot = {
  items: [{ content: 'Run tests', activeForm: 'Running tests', status: 'in_progress' }],
  total: 1,
  completed: 0,
  activeLabel: 'Running tests',
  updatedAt: 42,
};

interface HistoryCall { method: string; sessionId: string; opts: Record<string, any> }

interface Harness {
  history: HistoryCall[];
  published: Record<string, any>[];
  debug: Record<string, any>[];
  todos: Array<{ sessionId: string; snapshot: TodoSnapshot }>;
  context: Record<string, any>[];
  order: string[];
  assistants: string[];
  sink: ReturnType<typeof createTranscriptSink>;
}

function harness(opts: {
  debug?: boolean;
  deps?: Partial<TranscriptSinkDeps>;
  onTodoUpdate?: (snapshot: TodoSnapshot) => void;
} = {}): Harness {
  const history: HistoryCall[] = [];
  const published: Record<string, any>[] = [];
  const debug: Record<string, any>[] = [];
  const todos: Array<{ sessionId: string; snapshot: TodoSnapshot }> = [];
  const context: Record<string, any>[] = [];
  const order: string[] = [];
  const assistants: string[] = [];

  const deps: Partial<TranscriptSinkDeps> = {
    appendTool: async (sessionId, value) => { history.push({ method: 'tool', sessionId, opts: value as any }); },
    appendToolResult: async (sessionId, value) => { history.push({ method: 'toolResult', sessionId, opts: value as any }); },
    appendSubagentEnd: async (sessionId, value) => { history.push({ method: 'subagentEnd', sessionId, opts: value as any }); },
    appendAssistant: async (sessionId, value) => { history.push({ method: 'assistant', sessionId, opts: value as any }); },
    setTodos: (sessionId, value) => { todos.push({ sessionId, snapshot: value }); },
    publishMessage: (payload) => { order.push('publish'); published.push(payload); },
    publishTodos: (payload) => { published.push({ kind: 'todos', ...payload }); },
    publishDebugUpdated: (payload) => { debug.push(payload); },
    persistContextUsage: async (input) => { context.push(input); },
    ...opts.deps,
  };

  const sink = createTranscriptSink({
    sessionId: SESSION,
    channel: CHANNEL,
    debug: opts.debug ?? false,
    onAssistantMessage: (text) => { order.push('assistantMsg'); assistants.push(text); },
    onTodoUpdate: opts.onTodoUpdate,
    flushDelta: (blockId) => { order.push(`flush:${blockId}`); },
    deps,
  });

  return { history, published, debug, todos, context, order, assistants, sink };
}

test('assistant media snapshots start after persistence with the exact published timestamp', async () => {
  let persist!: () => void;
  const writing = new Promise<void>(resolve => { persist = resolve; });
  const snapshotMedia = vi.fn();
  const h = harness({ deps: { appendAssistant: () => writing, snapshotMedia } });
  h.sink.onEvent({ type: 'assistant_text', text: '![](/a.png)', phase: 'background' });
  expect(snapshotMedia).not.toHaveBeenCalled();
  expect(h.published).toHaveLength(1);
  persist();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(snapshotMedia).toHaveBeenCalledWith({ sessionId: SESSION, ts: h.published[0].ts, text: '![](/a.png)' });
});

// ── tool_use ─────────────────────────────────────────────────────────────────

test('tool_use appends a history row and publishes the tool message', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-1', name: 'Bash', input: { command: 'ls' }, phase: 'foreground',
  });

  assert.deepEqual(h.history.map((c) => c.method), ['tool']);
  assert.equal(h.history[0].sessionId, SESSION);
  assert.equal(h.history[0].opts.toolName, 'Bash');
  assert.equal(h.history[0].opts.toolInput, 'ls');
  assert.equal(h.history[0].opts.toolUseId, 'tu-1', 'the id always correlates the row');
  assert.equal(h.history[0].opts.fullInput, undefined, 'no DEBUG fields without debug');
  assert.deepEqual(h.published, [{
    sessionId: SESSION, channel: CHANNEL, role: 'tool', text: '', toolName: 'Bash', toolInput: 'ls',
    ts: h.published[0].ts,
  }]);
  assert.deepEqual(h.debug, []);
});

test('tool_use carries the call\'s description on the row and the live event', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-d', name: 'Bash',
    input: { command: 'ls -la', description: '  List\n files ' }, phase: 'foreground',
  });

  assert.equal(h.history[0].opts.toolInput, 'ls -la');
  assert.equal(h.history[0].opts.toolDescription, 'List files');
  assert.equal(h.published[0].toolDescription, 'List files');
});

test('tool_use carries DEBUG toolUseId/fullInput and refreshes the transcript when debug is on', async () => {
  const input = { command: 'ls', nested: { a: 1 } };
  const h = harness({ debug: true });
  h.sink.onEvent({ type: 'tool_use', toolUseId: 'tu-debug', name: 'Bash', input, phase: 'foreground' });

  assert.equal(h.history[0].opts.toolUseId, 'tu-debug');
  assert.deepEqual(h.history[0].opts.fullInput, input);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(h.debug, [{ sessionId: SESSION, channel: CHANNEL }]);
});

test('tool_use attributes a subagent call and its spawn prompt', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-sub', name: 'Read', input: { file_path: '/x' },
    subagent, phase: 'foreground',
  });

  assert.deepEqual(h.history[0].opts.subagent, {
    id: 'toolu_parent', type: 'explore', description: 'scout', model: 'sonnet',
  });
  assert.deepEqual(h.history[0].opts.subagentSpawns, [{
    id: 'toolu_parent', type: 'explore', description: 'scout', prompt: 'look around',
  }]);
  assert.equal(h.published[0].subagentId, 'toolu_parent');
  assert.equal(h.published[0].subagentType, 'explore');
});

test('a lead worker call carries its team action on the row and the live event, whatever DEBUG says', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-send', name: 'mcp__cortex-workers__worker_send',
    input: { worker: 'alpha', message: 'Also cover the edge case' }, phase: 'foreground',
  });
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-stop', name: 'mcp__cortex-workers__worker_stop',
    input: { worker: 'alpha' }, phase: 'foreground',
  });
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-list', name: 'mcp__cortex-workers__worker_list', input: {}, phase: 'foreground',
  });
  const send = { op: 'send', worker: 'alpha', text: 'Also cover the edge case' };
  const stop = { op: 'stop', worker: 'alpha' };
  assert.deepEqual(h.history.map((c) => c.opts.teamAction), [send, stop, undefined]);
  assert.deepEqual(h.published.map((p) => p.teamAction), [send, stop, undefined]);
  assert.equal(h.history[0].opts.fullInput, undefined, 'the team action does not need DEBUG');
});

test('a subagent calling a tool of the same name carries no team action', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-sub-send', name: 'worker_send', input: { worker: 'alpha', message: 'x' },
    subagent, phase: 'foreground',
  });
  assert.equal(h.history[0].opts.teamAction, undefined);
});

// ── board_open ───────────────────────────────────────────────────────────────

const boardResult = (created: boolean) =>
  openedText({ id: 'a1b2c3d4', title: 'Ship it', dir: '/ctx/boards/ship-it', created, bound: [SESSION] });

test('a board_open row waits for its result and then carries the board it created', () => {
  const h = harness({ debug: true });
  h.sink.onEvent({
    type: 'tool_use', toolUseId: 'tu-board', name: 'mcp__cortex-web__board_open', input: { title: 'Ship it' }, phase: 'foreground',
  });
  assert.deepEqual(h.history, [], 'nothing is written until the call returns');
  assert.deepEqual(h.published, []);

  h.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-board', ok: true, content: boardResult(true), phase: 'foreground' });
  const action = { op: 'open', boardId: 'a1b2c3d4', title: 'Ship it', created: true };
  assert.deepEqual(h.history.map((c) => c.method), ['tool', 'toolResult'], 'the row precedes the lines that attach to it');
  assert.deepEqual(h.history[0].opts.boardAction, action);
  assert.equal(h.history[0].opts.toolName, 'mcp__cortex-web__board_open');
  assert.equal(h.history[0].opts.toolUseId, 'tu-board');
  assert.deepEqual(h.published, [{
    sessionId: SESSION, channel: CHANNEL, role: 'tool', text: '', toolName: 'mcp__cortex-web__board_open',
    toolInput: h.history[0].opts.toolInput, ts: h.published[0].ts, boardAction: action,
  }]);
  assert.equal(h.history[0].opts.ts, h.published[0].ts, 'row and event share one ts');
});

test('attaching to an existing board carries created=false, outside DEBUG too', () => {
  const h = harness();
  h.sink.onEvent({ type: 'tool_use', toolUseId: 'tu-b', name: 'cortex-web.board_open', input: { board: 'ship-it' }, phase: 'foreground' });
  h.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-b', ok: true, content: boardResult(false), phase: 'foreground' });
  const action = { op: 'open', boardId: 'a1b2c3d4', title: 'Ship it', created: false };
  assert.deepEqual(h.history.map((c) => c.opts.boardAction), [action]);
  assert.deepEqual(h.published.map((p) => p.boardAction), [action]);
});

test('a failed board_open is written without a board action', () => {
  const h = harness();
  h.sink.onEvent({ type: 'tool_use', toolUseId: 'tu-f', name: 'board_open', input: { board: 'nope' }, phase: 'foreground' });
  h.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-f', ok: false, content: 'board_open failed: no board "nope"', phase: 'foreground' });
  assert.deepEqual(h.history.map((c) => [c.method, c.opts.boardAction]), [['tool', undefined]]);
  assert.equal('boardAction' in h.published[0], false);
});

test('a board_open with no result is still written when the run closes; a subagent call is written at once', () => {
  const h = harness();
  h.sink.onEvent({ type: 'tool_use', toolUseId: 'tu-killed', name: 'board_open', input: { title: 'T' }, phase: 'foreground' });
  h.sink.onEvent({ type: 'tool_use', toolUseId: 'tu-sub', name: 'board_open', input: { title: 'T' }, subagent, phase: 'foreground' });
  assert.deepEqual(h.history.map((c) => c.opts.toolUseId), ['tu-sub']);
  void h.sink.onClose?.();
  assert.deepEqual(h.history.map((c) => c.opts.toolUseId), ['tu-sub', 'tu-killed']);
  assert.deepEqual(h.history.map((c) => c.opts.boardAction), [undefined, undefined]);
  // A late result for a released call writes nothing more.
  h.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-killed', ok: true, content: boardResult(true), phase: 'foreground' });
  assert.equal(h.history.length, 2);
});

// ── tool_result ──────────────────────────────────────────────────────────────

test('tool_result persists the full result and refreshes the transcript only in DEBUG mode', async () => {
  const off = harness();
  off.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-1', ok: true, content: 'out', phase: 'foreground' });
  assert.deepEqual(off.history, [], 'DEBUG-only result is dropped outside debug');
  assert.deepEqual(off.debug, []);

  const on = harness({ debug: true });
  on.sink.onEvent({ type: 'tool_result', toolUseId: 'tu-1', ok: false, content: 'boom', phase: 'foreground' });
  assert.deepEqual(on.history, [{
    method: 'toolResult', sessionId: SESSION,
    opts: { toolUseId: 'tu-1', content: 'boom', isError: true },
  }]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(on.debug, [{ sessionId: SESSION, channel: CHANNEL }]);
});

test('tool_result images are filed, recorded against the call and announced outside DEBUG too', async () => {
  const writes: Array<{ sessionId: string; toolUseId: string; count: number }> = [];
  const announced: Record<string, any>[] = [];
  const file = { name: 'tu-img-0.png', path: `workspace/tool-images/${SESSION}/tu-img-0.png`, size: 3, mimeType: 'image/png', type: 'image' as const };
  const h = harness({
    deps: {
      writeToolImages: async (sessionId, toolUseId, images) => {
        writes.push({ sessionId, toolUseId, count: images.length });
        return [file];
      },
      appendToolImages: async (sessionId, value) => { h.history.push({ method: 'toolImages', sessionId, opts: value as any }); },
      publishToolImages: (payload) => { announced.push(payload); },
    },
  });
  h.sink.onEvent({
    type: 'tool_result', toolUseId: 'tu-img', ok: true, content: '[image/png, 3 B]', phase: 'foreground',
    images: [{ mimeType: 'image/png', data: 'AAAA' }],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(writes, [{ sessionId: SESSION, toolUseId: 'tu-img', count: 1 }]);
  assert.deepEqual(h.history, [{ method: 'toolImages', sessionId: SESSION, opts: { toolUseId: 'tu-img', images: [file] } }],
    'the image row is written; the result text stays DEBUG-only');
  assert.deepEqual(announced, [{ sessionId: SESSION, channel: CHANNEL }]);
  assert.deepEqual(h.debug, []);
});

test('tool_result images that yield no file record and announce nothing', async () => {
  const announced: Record<string, any>[] = [];
  const h = harness({
    deps: {
      writeToolImages: async () => [],
      appendToolImages: async (sessionId, value) => { h.history.push({ method: 'toolImages', sessionId, opts: value as any }); },
      publishToolImages: (payload) => { announced.push(payload); },
    },
  });
  h.sink.onEvent({
    type: 'tool_result', toolUseId: 'tu-x', ok: true, content: '', phase: 'foreground',
    images: [{ mimeType: 'text/plain', data: 'AAAA' }],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(h.history, []);
  assert.deepEqual(announced, []);
});

// ── subagent_end ─────────────────────────────────────────────────────────────

test('subagent_end persists the terminal state and publishes a state correction', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'subagent_end', parentToolUseId: 'toolu_parent', status: 'killed', phase: 'foreground',
  });

  assert.deepEqual(h.history, [{
    method: 'subagentEnd', sessionId: SESSION,
    opts: { subagentId: 'toolu_parent', status: 'killed', ts: h.history[0].opts.ts },
  }]);
  assert.deepEqual(h.published, [{
    sessionId: SESSION, channel: CHANNEL, role: 'assistant', text: '', ts: h.published[0].ts,
    subagentId: 'toolu_parent', subagentEnded: 'killed',
  }]);
});

test('subagent_end without a parent id is a no-op', () => {
  const h = harness();
  h.sink.onEvent({ type: 'subagent_end', parentToolUseId: '', status: 'completed', phase: 'foreground' });
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.published, []);
});

// ── todo_update ──────────────────────────────────────────────────────────────

test('todo_update records the snapshot, publishes it and refreshes the platform status', () => {
  const seen: TodoSnapshot[] = [];
  const h = harness({ onTodoUpdate: (s) => seen.push(s) });
  h.sink.onEvent({ type: 'todo_update', toolUseId: 'tu-todo', snapshot, phase: 'foreground' });

  assert.deepEqual(h.todos, [{ sessionId: SESSION, snapshot }]);
  assert.deepEqual(h.published, [{
    kind: 'todos', sessionId: SESSION, channel: CHANNEL, snapshot,
  }]);
  assert.deepEqual(seen, [snapshot]);
});

// ── context_usage ────────────────────────────────────────────────────────────

test('context_usage persists the snapshot through the context-usage seam', async () => {
  const h = harness();
  await h.sink.onEvent({
    type: 'context_usage', usedTokens: 60000, contextWindow: 200000, percent: 30,
    accuracy: 'estimate', phase: 'foreground',
  });

  assert.deepEqual(h.context, [{
    sessionId: SESSION, channel: CHANNEL,
    usage: { usedTokens: 60000, contextWindow: 200000, percent: 30, accuracy: 'estimate' },
  }]);
});

// ── assistant_text ───────────────────────────────────────────────────────────

test('assistant_text flushes the block, streams to chat, persists and publishes in that order', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'assistant_text', text: 'hello', blockId: 'b1', phase: 'foreground',
  });

  assert.deepEqual(h.assistants, ['hello']);
  assert.deepEqual(h.order, ['flush:b1', 'assistantMsg', 'publish']);
  assert.deepEqual(h.history, [{
    method: 'assistant', sessionId: SESSION,
    opts: { text: 'hello', ts: h.history[0].opts.ts, noticeLevel: undefined, noticeAction: undefined },
  }]);
  assert.deepEqual(h.published, [{
    sessionId: SESSION, channel: CHANNEL, role: 'assistant', text: 'hello',
    ts: h.published[0].ts, blockId: 'b1',
  }]);
});

test('assistant_text carries notice level/action into the persisted and published rows', () => {
  const noticeLevel: ChatNoticeLevel = 'warning';
  const noticeAction: NoticeAction = { kind: 'cancel-resume' };
  const h = harness();
  h.sink.onEvent({
    type: 'assistant_text', text: 'paused', phase: 'foreground', noticeLevel, noticeAction,
  });

  assert.equal(h.history[0].opts.noticeLevel, 'warning');
  assert.deepEqual(h.history[0].opts.noticeAction, { kind: 'cancel-resume' });
  assert.equal(h.published[0].noticeLevel, 'warning');
  assert.deepEqual(h.published[0].noticeAction, { kind: 'cancel-resume' });
});

test('assistant_text with subagent attribution is withheld from chat but persisted and published tagged', () => {
  const h = harness();
  h.sink.onEvent({
    type: 'assistant_text', text: 'subagent notes', blockId: 'b2', subagent, phase: 'foreground',
  });

  assert.deepEqual(h.assistants, [], 'subagent prose never reaches the chat surface');
  assert.deepEqual(h.order, ['flush:b2', 'publish']);
  assert.deepEqual(h.history[0].opts.subagent, {
    id: 'toolu_parent', type: 'explore', description: 'scout', model: 'sonnet',
  });
  assert.deepEqual(h.history[0].opts.subagentSpawns, [{
    id: 'toolu_parent', type: 'explore', description: 'scout', prompt: 'look around',
  }]);
  assert.equal(h.published[0].subagentId, 'toolu_parent');
  assert.equal(h.published[0].subagentDescription, 'scout');
});

test('assistant_text still streams empty text to chat but persists nothing', () => {
  const h = harness();
  h.sink.onEvent({ type: 'assistant_text', text: '', phase: 'foreground' });

  assert.deepEqual(h.assistants, ['']);
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.published, []);
});

test('a background wake is written as a system turn: history row, ledger turn and live row, in that order', async () => {
  const order: string[] = [];
  const users: Record<string, any>[] = [];
  const turns: Array<{ channel: string; opts: Record<string, any> }> = [];
  const h = harness({ deps: {
    appendUser: async (_sessionId, value) => { order.push('history'); users.push(value as any); },
    beginLedgerTurn: async (channel, value) => { order.push('ledger'); turns.push({ channel, opts: value }); },
  } });
  const summaries = ['Background command "wait A" completed (exit code 0)', 'Background command "wait B" completed (exit code 0)'];
  h.sink.onEvent({ type: 'background_wake', summaries, phase: 'background' });
  const text = summaries.join('\n');

  // Written synchronously, so the rows the woken turn writes next land after it.
  assert.deepEqual(order, ['history', 'ledger']);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, text);
  assert.equal(users[0].systemOrigin, 'background-task');
  // A history `user` row opens a turn index, so the ledger gets one too or rewind would drift.
  assert.deepEqual(turns, [{ channel: CHANNEL, opts: { userMessageTs: `bg-wake:${users[0].ts}`, userMessageText: text } }]);
  assert.deepEqual(h.published, [{
    sessionId: SESSION, channel: CHANNEL, role: 'user', text, ts: users[0].ts, systemOrigin: 'background-task',
  }]);
  assert.deepEqual(h.assistants, [], 'nothing reaches the platform stream');
});

test('a background wake on a channel with no ledger still writes its row', async () => {
  const users: Record<string, any>[] = [];
  const h = harness({ deps: {
    appendUser: async (_sessionId, value) => { users.push(value as any); },
    beginLedgerTurn: async () => { throw new Error('No conversation for channel'); },
  } });
  h.sink.onEvent({ type: 'background_wake', summaries: [], phase: 'background' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '');
  assert.equal(h.published.length, 1);
});

test('unrelated RunEvents are ignored without touching any seam', () => {
  const h = harness();
  h.sink.onEvent({ type: 'turn_progress', numTurns: 3 });
  h.sink.onEvent({ type: 'error', message: 'x', fatal: false });
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.published, []);
  assert.deepEqual(h.debug, []);
  assert.deepEqual(h.todos, []);
});


test('thinking persists and publishes separately without reaching platform output', () => {
  const appendThinking = vi.fn(async () => {});
  const h = harness({ deps: { appendThinking } });
  h.sink.onEvent({ type: 'assistant_thinking', text: 'Consider the options', blockId: 'm:0', phase: 'foreground' });
  expect(h.order).toEqual(['flush:m:0', 'publish']);
  expect(h.assistants).toEqual([]);
  expect(appendThinking).toHaveBeenCalledWith(SESSION, {
    text: 'Consider the options', blockId: 'm:0', ts: h.published[0].ts,
  });
  expect(h.published[0]).toMatchObject({ role: 'thinking', blockId: 'm:0', text: 'Consider the options' });
  h.sink.onEvent({ type: 'assistant_thinking', text: '', phase: 'background' });
  expect(appendThinking).toHaveBeenCalledTimes(1);
});

// ── context usage: live to clients, throttled into the session registry ──────────────────────

import { ContextUsageWriter } from '../../src/orchestration/transcript-sink.js';

function usageWriter(intervalMs = 3_000) {
  let now = 1_000_000;
  const stored: number[] = [];
  const published: number[] = [];
  const writer = new ContextUsageWriter({
    now: () => new Date(now).toISOString(),
    update: async (_sessionId, updates) => { stored.push(updates.contextUsage.usedTokens); },
    publish: (snapshotValue) => { published.push(snapshotValue.usedTokens); },
  }, intervalMs, () => now);
  const usage = (usedTokens: number) => ({ usedTokens, contextWindow: 200_000, percent: 1, accuracy: 'exact' as const });
  const send = (usedTokens: number, sessionId = 's1') => writer.persist({ sessionId, channel: `web:${sessionId}`, usage: usage(usedTokens) });
  return { writer, stored, published, send, advance: (ms: number) => { now += ms; vi.advanceTimersByTime(ms); } };
}

test('context usage: a burst writes the first snapshot at once and the latest once per interval', async () => {
  vi.useFakeTimers();
  try {
    const w = usageWriter();
    await w.send(1);
    await w.send(2);
    await w.send(3);
    assert.deepEqual(w.stored, [1], 'one registry write for the burst so far');
    assert.deepEqual(w.published, [1, 2, 3], 'every snapshot reached clients live');
    w.advance(3_000);
    await vi.runAllTimersAsync();
    assert.deepEqual(w.stored, [1, 3], 'the trailing write lands the newest value');
    await w.send(4);
    assert.deepEqual(w.stored, [1, 3], 'still inside the interval of the trailing write');
    await w.send(5, 's2');
    assert.deepEqual(w.stored, [1, 3, 5], 'other sessions are throttled separately');
    await w.writer.flush('s1');
    assert.deepEqual(w.stored, [1, 3, 5, 4], 'a run that ends writes what is held');
    await vi.runAllTimersAsync();
    assert.deepEqual(w.stored, [1, 3, 5, 4], 'and nothing twice');
  } finally {
    vi.useRealTimers();
  }
});

test('context usage: the sink flushes the held snapshot when its run closes', async () => {
  const flushed: string[] = [];
  const sink = createTranscriptSink({
    sessionId: SESSION, channel: CHANNEL, debug: false,
    deps: { persistContextUsage: async () => {}, flushContextUsage: async (sessionId) => { flushed.push(sessionId); } },
  });
  sink.onClose?.();
  assert.deepEqual(flushed, [SESSION]);
});
