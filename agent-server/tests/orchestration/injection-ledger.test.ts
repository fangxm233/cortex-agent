import { beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';

import {
  beginInjection, createInjectionObserver, resetInjectionLedger, type InjectionLedgerDeps,
} from '../../src/orchestration/injection-ledger.js';
import type { RunEvent, RunPhase } from '../../src/domain/runs/events.js';
import type { ToolUseSubagent } from '../../src/agent-adapter/normalize/event-types.js';
import type { TodoSnapshot } from '../../src/core/types/agent-types.js';

const SESSION = 'sess-ledger-1';
const CHANNEL = 'web:sess-ledger-1';
const NAME = 'cortex-ledger';

const subagent: ToolUseSubagent = {
  parentToolUseId: 'toolu_parent', type: 'explore', description: 'scout', model: 'sonnet',
};

const snapshot: TodoSnapshot = {
  items: [{ content: 'Run tests', activeForm: 'Running tests', status: 'in_progress' }],
  total: 1, completed: 0, activeLabel: 'Running tests', updatedAt: 42,
};

beforeEach(() => { resetInjectionLedger(); });

/** One of every row kind a continuation can produce, tagged with `phase`. */
function continuationEvents(phase: RunPhase): RunEvent[] {
  return [
    { type: 'assistant_thinking', text: 'consider', blockId: 'blk-0', phase },
    { type: 'assistant_text', text: 'looking now', blockId: 'blk-1', phase },
    { type: 'assistant_text', text: 'notes', subagent, phase },
    {
      type: 'assistant_text', text: 'Usage limit reached', noticeLevel: 'warning',
      noticeAction: { kind: 'cancel-resume' }, phase,
    },
    { type: 'tool_use', toolUseId: 'tu-1', name: 'remote_bash', input: { device: 'hub', command: 'ls' }, phase },
    { type: 'tool_use', toolUseId: 'tu-2', name: 'Task', input: { subagent_type: 'explore', description: 'scout', prompt: 'look' }, phase },
    { type: 'tool_use', toolUseId: 'tu-3', name: 'Read', input: { file_path: '/x' }, subagent, phase },
    {
      type: 'tool_result', toolUseId: 'tu-1', ok: true, content: 'out', phase,
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
    },
    { type: 'todo_update', toolUseId: 'tu-todo', snapshot, phase },
    { type: 'subagent_end', parentToolUseId: 'tu-2', status: 'completed', phase },
    { type: 'context_usage', usedTokens: 500, contextWindow: 1000, percent: 50, accuracy: 'exact', phase },
  ];
}

function ledgerDeps(streamed: string[] = [], status: unknown[] = []): InjectionLedgerDeps {
  return {
    getStreamingCallback: () => (text) => { streamed.push(text); },
    publishMessage: () => {},
    publishDelivered: () => {},
    publishStatus: (ev) => { status.push(ev); },
    persistPending: async () => {},
    commitPending: async () => ({ committedTs: 'T' }),
    setAsideUnsent: async () => true,
    publishUnsent: () => {},
    track: () => {},
    now: () => 'T',
    captureDebug: true,
  };
}

test('the ledger streams the agent\'s own continuation prose, never a subagent\'s', async () => {
  const streamed: string[] = [];
  const ledger = createInjectionObserver(ledgerDeps(streamed), CHANNEL, SESSION);
  for (const event of continuationEvents('background')) await ledger.onEvent(event);

  assert.deepEqual(streamed, ['looking now', 'Usage limit reached']);
});

test('the spontaneous reply marks the session running once, and its result seals it', async () => {
  const status: Array<{ running: boolean }> = [];
  const ledger = createInjectionObserver(ledgerDeps([], status), CHANNEL, SESSION);
  for (const event of continuationEvents('background')) await ledger.onEvent(event);
  await ledger.onEvent({ type: 'background_result', result: { pendingBackgroundTasks: 0 } as never });

  assert.deepEqual(status.map((s) => s.running), [true, false]);
});

test('a run whose hold shows its background phase is not streamed a second time', async () => {
  const streamed: string[] = [];
  const ledger = createInjectionObserver(
    ledgerDeps(streamed), CHANNEL, SESSION, { backgroundRendered: true },
  );
  for (const event of continuationEvents('background')) await ledger.onEvent(event);

  assert.deepEqual(streamed, []);
});

test('foreground prose is the running turn\'s to stream', async () => {
  const streamed: string[] = [];
  const ledger = createInjectionObserver(ledgerDeps(streamed), CHANNEL, SESSION);
  for (const event of continuationEvents('foreground')) await ledger.onEvent(event);

  assert.deepEqual(streamed, []);
});

test('a delivery ack hands its transcript position to the commit', async () => {
  const commits: unknown[] = [];
  const deps: InjectionLedgerDeps = {
    ...ledgerDeps(),
    commitPending: async (record, position) => { commits.push([record.id, position]); return { committedTs: 'T' }; },
  };
  const record = {
    id: 'pin-pos', sessionId: SESSION, channel: CHANNEL, messageId: 'web-pos', backend: 'pi',
    selection: null, text: 'steer', createdAt: 'T',
  };
  await beginInjection(deps, record);
  const ledger = createInjectionObserver(deps, CHANNEL, SESSION);
  await ledger.onEvent({ type: 'injection_delivered', injectionId: 'pin-pos', foldedIntoTurn: true, position: { after: 'e5' } });
  assert.deepEqual(commits, [['pin-pos', { after: 'e5' }]]);
});
