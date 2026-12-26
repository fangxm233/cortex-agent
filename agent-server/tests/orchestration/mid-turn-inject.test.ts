import { test, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createWorkspace } from '../../src/core/workspace.js';

const liveSettings = vi.hoisted(() => ({ injectWaitMaxS: 600 }));
vi.mock('@core/settings.js', () => ({ getSettings: () => liveSettings }));

import {
  isInjectableMessage,
  tryInjectIntoLiveTurn,
  _test as injectTest,
  type MidTurnInjectDeps,
} from '../../src/orchestration/mid-turn-inject.js';
import { SYNTHETIC_CALLBACK_SENDER } from '../../src/platform/types.js';
import { WORKSPACE_DIR } from '../../src/core/paths.js';
import { runRegistry } from '../../src/core/run-registry.js';
import { sessionStore } from '../../src/store/session-registry-repo.js';
import { conversationHistory } from '../../src/store/conversation-history-repo.js';
import { createTranscriptSink, isBackgroundRowEvent } from '../../src/orchestration/transcript-sink.js';

const CHANNEL = 'web:sess-1';
const SESSION = 'track-sess-1';
/** Primary key the fixture run is registered under, so `getByChannel` selects it like production. */
const REGISTRY_KEY = 'mid-turn-inject-fixture';

// Injection state is per-channel and module-scoped (it outlives a single turn by design), so each
// test starts from a clean registry rather than inheriting the previous test's pending messages.
beforeEach(() => {
  injectTest.reset();
  liveSettings.injectWaitMaxS = 600;
  runRegistry.remove(REGISTRY_KEY);
});

/**
 * A live `AgentRun` stand-in — the handle `tryInjectIntoLiveTurn` selects and steers. The run owns
 * the backend injection-ack translation and its own background continuation events; the ledger
 * subscribes to it and drives phase two from those `RunEvent`s. The `emit` methods below are the
 * run's own event stream, so the assertions keep observing the same acks and continuations.
 */
interface FakeRun {
  backend: string;
  injectedTexts: string[];
  injectedMessages: any[];
  transcriptRecorded: boolean;
  backgroundRendered: boolean;
  status: string;
  /** Set only by the tests that care where the run is: absent, no turn is in progress. */
  phase?: string;
  /** The foreground turn is over and the run lives on in its background phase. */
  endForeground(): Promise<void>;
  steer(msg: any, injectionId?: string): Promise<'folded' | 'queued' | 'refused'>;
  subscribe(observer: RunObserverLike): () => void;
  /** The run ends with `status`, closing its observers the way `AgentRun.finishTerminal` does. */
  close(status: string): Promise<void>;
  deliver(text: string, foldedIntoTurn: boolean): Promise<void>;
  undeliver(text: string): Promise<void>;
  backgroundAssistantText(text: string, model?: unknown, subagent?: unknown): Promise<void>;
  backgroundToolUse(name: string, input: unknown, toolUseId?: string, subagent?: unknown): Promise<void>;
  backgroundToolResult(toolUseId: string, content: string, isError: boolean, subagent?: unknown): Promise<void>;
  backgroundContextUsage(usage: any): Promise<void>;
  backgroundResult(result: unknown): Promise<void>;
}

interface RunObserverLike { onEvent(event: any): void | Promise<void>; onClose?(): void | Promise<void> }

/** A run whose `steer()` records the message and whose event stream the test drives directly. */
function fakeRun(opts: { accepts?: boolean; backend?: string } = {}): FakeRun {
  const backend = opts.backend ?? 'claude';
  const injectedTexts: string[] = [];
  const injectedMessages: any[] = [];
  const observers = new Set<RunObserverLike>();
  const pending: Array<{ id: string; text: string }> = [];
  const emit = async (event: any): Promise<void> => {
    for (const observer of [...observers]) await observer.onEvent(event);
  };
  const takePending = (text: string): { id: string; text: string } | undefined => {
    const index = pending.findIndex((entry) => entry.text === text);
    if (index === -1) return undefined;
    return pending.splice(index, 1)[0];
  };
  const run: FakeRun = {
    backend,
    injectedTexts,
    injectedMessages,
    transcriptRecorded: true,
    backgroundRendered: false,
    status: 'running',
    endForeground: async () => {
      run.phase = 'background';
      await emit({ type: 'phase', phase: 'background', pendingBackground: 0, undeliveredBackground: 0 });
    },
    close: async (status) => {
      run.status = status;
      run.phase = 'done';
      for (const observer of [...observers]) await observer.onClose?.();
    },
    steer: async (msg, injectionId) => {
      const id = injectionId ?? 'unknown';
      pending.push({ id, text: msg.text });
      injectedTexts.push(msg.text);
      injectedMessages.push(msg);
      if (opts.accepts === false) {
        const index = pending.findIndex((entry) => entry.id === id);
        if (index !== -1) pending.splice(index, 1);
        return 'refused';
      }
      return 'folded';
    },
    subscribe: (observer) => {
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    deliver: async (text, foldedIntoTurn) => {
      const entry = takePending(text);
      if (!entry) return;
      await emit({ type: 'injection_delivered', injectionId: entry.id, foldedIntoTurn });
    },
    undeliver: async (text) => {
      const entry = takePending(text);
      if (!entry) return;
      await emit({ type: 'injection_rejected', injectionId: entry.id, reason: 'undelivered' });
    },
    backgroundAssistantText: (text, model, subagent) => emit({
      type: 'assistant_text', text, phase: 'background',
      ...(model ? { model } : {}), ...(subagent ? { subagent } : {}),
    }),
    backgroundToolUse: (name, input, toolUseId, subagent) => emit({
      type: 'tool_use', name, input, toolUseId: toolUseId ?? '', phase: 'background',
      ...(subagent ? { subagent } : {}),
    }),
    backgroundToolResult: (toolUseId, content, isError, subagent) => emit({
      type: 'tool_result', toolUseId, ok: !isError, content, phase: 'background',
      ...(subagent ? { subagent } : {}),
    }),
    backgroundContextUsage: (usage) => emit({ type: 'context_usage', ...usage, phase: 'background' }),
    backgroundResult: (result) => emit({ type: 'background_result', result }),
  };
  return run;
}

interface Recorder {
  deps: MidTurnInjectDeps;
  history: any[];
  published: any[];
  delivered: any[];
  status: any[];
  ledger: any[];
  persisted: any[];
  track: number[];
  streamed: string[];
  marked: string[];
  unmarked: string[];
  contexts: any[];
  unsent: any[];
}

function recorder(overrides: Partial<MidTurnInjectDeps> = {}, run?: FakeRun): Recorder {
  // Register the live run the way `startRun` does, so the router selects it through the same
  // channel-keyed registry production uses (an absent run means "no live execution on the channel").
  if (run) {
    runRegistry.register({
      channel: CHANNEL,
      executionId: null,
      registryKey: REGISTRY_KEY,
      kind: 'local',
      kill: () => true,
      backend: run.backend,
      run: run as any,
      trackSessionId: SESSION,
    });
  }
  const history: any[] = [];
  const published: any[] = [];
  const delivered: any[] = [];
  const status: any[] = [];
  const ledger: any[] = [];
  const persisted: any[] = [];
  const track: number[] = [];
  const streamed: string[] = [];
  const marked: string[] = [];
  const unmarked: string[] = [];
  const contexts: any[] = [];
  const unsent: any[] = [];
  let clock = 0;
  let pendingId = 0;
  const now = () => `2026-07-25T00:00:0${clock++}.000Z`;
  const deps: MidTurnInjectDeps = {
    getLiveExecutions: (channel) => runRegistry.getByChannel(channel).map((entry) => ({
      backend: entry.backend,
      run: entry.run as any,
      trackSessionId: entry.trackSessionId ?? null,
    })),
    getStreamingCallback: () => (text: string) => streamed.push(text),
    publishMessage: (ev) => published.push(ev),
    publishDelivered: (ev) => delivered.push(ev),
    publishStatus: (ev) => status.push(ev),
    persistPending: async (record) => { persisted.push(record); },
    commitPending: async (record) => {
      const committedTs = now();
      history.push({ kind: 'user', sessionId: record.sessionId, text: record.text, ts: committedTs, attachments: record.attachments });
      ledger.push({ channel: record.channel, sessionId: record.sessionId, text: record.text, messageId: record.messageId });
      return { committedTs };
    },
    setAsideUnsent: async () => true,
    publishUnsent: (ev) => unsent.push(ev),
    createPendingId: () => `pin-${++pendingId}`,
    markPending: async (record) => { marked.push(record.messageId); },
    unmarkPending: async (record) => { unmarked.push(record.messageId); },
    track: (d) => track.push(d),
    now,
    ...overrides,
  };
  // The run's one transcript recorder, as the conversation turn subscribes it at the run's start:
  // the reply to an injected message is a background turn of the run, written by the real
  // transcript sink (only its store/bus edges are faked). The ledger writes none of it.
  if (run?.transcriptRecorded) {
    const sink = createTranscriptSink({
      sessionId: SESSION, channel: CHANNEL, debug: false,
      deps: {
        appendAssistant: async (sessionId, o) => { history.push({ kind: 'assistant', sessionId, ...o }); },
        appendTool: async (sessionId, o) => { history.push({ kind: 'tool', sessionId, ...o }); },
        publishMessage: (ev) => published.push(ev),
        persistContextUsage: async (input) => { contexts.push(input); },
      },
    });
    run.subscribe({
      onEvent: (event) => (isBackgroundRowEvent(event) ? sink.onEvent(event) : undefined),
      onClose: () => sink.onClose?.(),
    });
  }
  return { deps, history, published, delivered, status, ledger, persisted, track, streamed, marked, unmarked, contexts, unsent };
}

const baseCtx = {
  channel: CHANNEL, sessionId: SESSION, text: 'skip the rest',
  senderId: 'U1', messageId: 'web_1',
};

// --- Pure gate: what may be folded into a turn already in flight ---

test('isInjectableMessage: a plain user message qualifies', () => {
  assert.equal(isInjectableMessage({ text: 'hello', senderId: 'U1' }), true);
});

test('isInjectableMessage: a !command never injects — it carries its own execution semantics', () => {
  assert.equal(isInjectableMessage({ text: '!cancel', senderId: 'U1' }), false);
  assert.equal(isInjectableMessage({ text: '  !thread coder go', senderId: 'U1' }), false);
});

test('isInjectableMessage: a synthetic wake/callback must open its own turn, not fold into one', () => {
  assert.equal(isInjectableMessage({ text: 'a child finished', senderId: SYNTHETIC_CALLBACK_SENDER }), false);
});

test('isInjectableMessage: a file-only message qualifies, a blank one without files does not', () => {
  assert.equal(isInjectableMessage({ text: '', senderId: 'U1', hasFiles: true }), true);
  assert.equal(isInjectableMessage({ text: '  ', senderId: 'U1' }), false);
  assert.equal(isInjectableMessage({ text: '', senderId: 'U1', hasFiles: false }), false);
});

// --- Fallback: everything that must keep today's conduit-queue behaviour ---

test('no live execution on the channel → not injected without preparing platform files', async () => {
  const r = recorder();
  let preparations = 0;
  const prepareBackendAttachments = async () => {
    preparations += 1;
    return [{ mimeType: 'text/plain', path: '/tmp/platform.txt' }];
  };

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, prepareBackendAttachments }), false);
  assert.equal(preparations, 0, 'platform downloads stay lazy until an injectable target exists');
  assert.deepEqual(r.published, [], 'nothing surfaced when the message is going to be queued');
  assert.deepEqual(r.track, []);
});

test('backend refuses the injection (turn already finished) → not injected, no surfacing', async () => {
  const run = fakeRun({ accepts: false });
  const r = recorder({}, run);
  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), false);
  assert.deepEqual(run.injectedTexts, ['skip the rest'], 'it was attempted');
  assert.deepEqual(r.published, [], 'a refused injection must not leave a phantom message');
  assert.deepEqual(r.history, []);
  assert.deepEqual(r.track, [], 'no busy-gate leak on the refused path');
});

test('a !command on a busy channel keeps the queue even with an injectable turn live', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: '!cancel' }), false);
  assert.deepEqual(run.injectedTexts, []);
});

test('an unresolved session id → not injected (nothing to surface the message against)', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, sessionId: null }), false);
});

// --- Target selection: only the conversation's own run, never a subagent child on its channel ---

const CHILD_KEY = 'mid-turn-inject-child';

function registerChild(run: FakeRun): void {
  // A background subagent registers on the parent's channel with no session of its own.
  runRegistry.register({
    channel: CHANNEL, executionId: null,
    registryKey: CHILD_KEY, kind: 'local', kill: () => true, backend: run.backend,
    run: run as any, trackSessionId: null,
  });
}

test('a background subagent still running after the parent turn ended → not injected, message queues', async () => {
  const child = fakeRun();
  const r = recorder();
  registerChild(child);
  try {
    assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), false);
    assert.deepEqual(child.injectedTexts, [], 'the child must never receive the user message');
  } finally {
    runRegistry.remove(CHILD_KEY);
  }
});

test('a subagent registered after the parent run does not steal the injection from it', async () => {
  const parent = fakeRun();
  const child = fakeRun();
  const r = recorder({}, parent);
  registerChild(child);
  try {
    assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), true);
    assert.deepEqual(parent.injectedTexts, ['skip the rest']);
    assert.deepEqual(child.injectedTexts, []);
  } finally {
    runRegistry.remove(CHILD_KEY);
  }
});

// --- Phase 1 of the commit: surfaced as PENDING, nothing recorded yet ---

test('injects into the live turn and surfaces the message immediately, marked pending', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), true);

  assert.deepEqual(run.injectedTexts, ['skip the rest']);
  assert.equal(r.published.length, 1, 'published straight away — not held until a turn starts');
  assert.equal(r.published[0].role, 'user');
  assert.equal(r.published[0].channel, CHANNEL);
  assert.equal(r.published[0].pending, true, 'the model has not read it yet, and the row must say so');
  assert.deepEqual(r.track, [+1], 'the reply window holds the busy gate');
});

test('durable pending state adds a platform marker before the message is consumed', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  assert.deepEqual(r.marked, ['web_1']);
  assert.deepEqual(r.unmarked, [], 'the marker remains while the model has not read the message');
});

test('platform marker failures never reject an accepted injection or its commit', async () => {
  const run = fakeRun();
  const r = recorder({
    markPending: async () => { throw new Error('mark failed'); },
    unmarkPending: async () => { throw new Error('unmark failed'); },
  }, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), true);
  await assert.doesNotReject(run.deliver('skip the rest', true));
  assert.equal(r.delivered.length, 1, 'durable delivery is independent of cosmetic reactions');
  assert.deepEqual(r.track, [+1, -1]);
});

test('writing does not record: no history entry and no ledger turn until the model reads it', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  assert.deepEqual(r.history, [], 'a queued-inside-the-backend message is not part of the record yet');
  assert.deepEqual(r.ledger, [], 'and it owns no turn yet');
});

// --- Phase 2: the echo commits it, at the point the model actually read it ---

test('output written before the model read the message is recorded ABOVE it', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  // The turn that was already running keeps writing into the same history. This paragraph was
  // produced without the model ever having seen the injected message.
  r.history.push({ kind: 'assistant', sessionId: SESSION, text: 'still answering the previous question', ts: r.deps.now() });

  await run.deliver('skip the rest', true);

  assert.deepEqual(
    r.history.map((h) => h.kind), ['assistant', 'user'],
    'the record must not claim the agent replied to something it had not read',
  );
  assert.equal(r.history[1].text, 'skip the rest');
});

test('the committed history record is stamped with the consumption time, not the write time', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  const writeTs = r.published[0].ts;

  await run.deliver('skip the rest', true);

  assert.equal(r.history.length, 1);
  assert.notEqual(r.history[0].ts, writeTs, 'the write instant is not when it entered the conversation');
  assert.equal(r.history[0].ts, r.delivered[0].committedTs, 'history and the delivered ack share the commit key');
});

test('the ledger turn opens WITH the history record, so rewind indices stay aligned', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  assert.deepEqual(r.ledger, [], 'no turn while the message is still queued inside the backend');

  await run.deliver('skip the rest', true);

  assert.equal(r.ledger.length, 1, 'rewind indexes turns positionally — a user record without its turn misaligns every later edit');
  assert.equal(r.ledger[0].text, 'skip the rest');
  assert.equal(r.ledger[0].messageId, 'web_1');
  assert.equal(r.history.filter((h) => h.kind === 'user').length, 1, 'one user record, one ledger turn');
});

test('attachments ride along to the backend, the pending row, and the committed record', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  const attachments = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, attachments }), true);
  assert.deepEqual(run.injectedMessages[0].attachments, [{
    mimeType: 'image/png',
    path: path.join(WORKSPACE_DIR, 'attachments', 'a.png'),
  }]);
  assert.deepEqual(r.published[0].attachments, attachments);

  await run.deliver('skip the rest', true);
  assert.deepEqual(r.history[0].attachments, attachments);
});

test('a clean session\'s injected attachments are copied into its workspace inputs/', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  fs.mkdirSync(path.join(WORKSPACE_DIR, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE_DIR, 'attachments', 'up_2.png'), 'img');
  const attachments = [{ name: 'shot.png', path: 'workspace/attachments/up_2.png', size: 3, mimeType: 'image/png', type: 'image' as const }];
  const workspace = createWorkspace('inject-clean');

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, attachments, workspace }), true);
  const copied = path.join(workspace, 'inputs', 'shot.png');
  assert.deepEqual(run.injectedMessages[0].attachments, [{ mimeType: 'image/png', path: copied, name: 'shot.png' }]);
  assert.equal(fs.readFileSync(copied, 'utf8'), 'img');
  assert.deepEqual(r.published[0].attachments, attachments, 'the transcript card keeps the upload');
});

test('mid-turn DEBUG prompt includes the image path sent through the adapter', async () => {
  const run = fakeRun();
  const r = recorder({ captureDebug: true }, run);
  const attachments = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, attachments }), true);
  assert.equal(
    r.persisted[0].agentMessage,
    `[User sent 1 image(s). Read these files to view them:\n${path.join(WORKSPACE_DIR, 'attachments', 'a.png')}\n]\n\nskip the rest`,
  );
});

test('a linked session reaches the backend as a [Referenced sessions] block; the record keeps the text as typed', async () => {
  const refId = 'sess-referenced-1';
  await sessionStore.registerSession({
    sessionId: refId, channel: `web:${refId}`, backend: 'claude', kind: 'local', projectId: 'orchard', label: 'Earlier plan',
  });
  await conversationHistory.appendUser(refId, { text: 'plan the migration' });
  await conversationHistory.appendAssistant(refId, { text: 'Migrate table A first.' });
  const run = fakeRun();
  const r = recorder({ captureDebug: true }, run);
  const text = `follow [Earlier plan](cortex://session/${refId})`;

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text, authoredBy: 'human' }), true);
  const steered: string = run.injectedMessages[0].text;
  assert.ok(steered.startsWith('[Referenced sessions]'), steered);
  assert.ok(steered.includes('Migrate table A first.'));
  assert.ok(steered.endsWith(`[/Referenced sessions]\n\n${text}`));
  assert.equal(r.persisted[0].text, text, 'the transcript shows the message as typed');
  assert.equal(r.persisted[0].agentMessage, steered, 'DEBUG records the expanded prompt');
  assert.equal(fs.readdirSync(path.join(WORKSPACE_DIR, 'attachments', SESSION, 'refs')).length, 1);
});

test('a report Cortex wrote is steered with its session links left as plain text', async () => {
  const refId = 'sess-referenced-2';
  await sessionStore.registerSession({
    sessionId: refId, channel: `web:${refId}`, backend: 'claude', kind: 'local', projectId: 'orchard', label: 'Worker',
  });
  await conversationHistory.appendUser(refId, { text: 'worker notes' });
  const run = fakeRun();
  const r = recorder({}, run);
  const text = `finished, see [Worker](cortex://session/${refId})`;

  assert.equal(await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx, text, systemOrigin: 'worker-result', authoredBy: 'automatic',
  }), true);
  assert.equal(run.injectedMessages[0].text, text);
});

test('an image sent without text folds into the live turn instead of waiting behind it', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  const attachments = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];

  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: '', attachments }), true);
  assert.deepEqual(run.injectedMessages[0].attachments, [
    { mimeType: 'image/png', path: path.join(WORKSPACE_DIR, 'attachments', 'a.png') },
  ]);
  assert.deepEqual(r.published[0].attachments, attachments);

  await run.deliver('', true);
  assert.equal(r.delivered.length, 1, 'the empty-text ack still commits the pending row');
});

test('platform files alone make a message injectable before they are downloaded', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  const platformPath = '/tmp/feishu-shot.png';

  assert.equal(await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx,
    text: '',
    hasPlatformFiles: true,
    prepareBackendAttachments: async () => [{ mimeType: 'image/png', path: platformPath }],
  }), true);
  assert.deepEqual(run.injectedMessages[0].attachments, [{ mimeType: 'image/png', path: platformPath }]);
});

test('a file-only message whose files all failed to download takes the queue', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx,
    text: '',
    hasPlatformFiles: true,
    prepareBackendAttachments: async () => [],
  }), false);
  assert.deepEqual(run.injectedMessages, [], 'a blank message is never written into the turn');
  assert.deepEqual(r.published, []);
});

test('lazy platform files join Web attachments for backend injection without changing transcript metadata', async () => {
  const run = fakeRun();
  const r = recorder({ captureDebug: true }, run);
  const webAttachments = [{ name: 'a.png', path: 'workspace/attachments/a.png', size: 3, mimeType: 'image/png', type: 'image' as const }];
  const platformPath = '/tmp/slack-report.txt';
  let preparations = 0;

  assert.equal(await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx,
    attachments: webAttachments,
    prepareBackendAttachments: async () => {
      preparations += 1;
      return [{ mimeType: 'text/plain', path: platformPath }];
    },
  }), true);

  assert.equal(preparations, 1);
  assert.deepEqual(run.injectedMessages[0].attachments, [
    { mimeType: 'text/plain', path: platformPath },
    { mimeType: 'image/png', path: path.join(WORKSPACE_DIR, 'attachments', 'a.png') },
  ]);
  assert.deepEqual(r.published[0].attachments, webAttachments, 'platform files stay backend-only metadata');
  assert.match(r.persisted[0].agentMessage, new RegExp(platformPath));
});

test('a backgrounded agent result carries its system origin onto the record and the provisional row', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx,
    text: '[Background agent bg-1 — check the logs]\n\nnothing on fire',
    systemOrigin: 'agent-result',
  }), true);

  // Both halves must carry it: the durable record is what a reload/other device reads, and the
  // provisional publish is what the open chat draws while the model has not read the message yet.
  // Without the second one the full result would flash as a user bubble and then collapse.
  assert.equal(r.persisted[0].systemOrigin, 'agent-result');
  assert.equal(r.published[0].systemOrigin, 'agent-result');
});

test('a message the human typed carries no system origin at all', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), true);

  assert.equal('systemOrigin' in r.persisted[0], false, 'absent, not undefined — it is persisted');
  assert.equal(r.published[0].systemOrigin, undefined);
});

// --- Fold-in, seen from orchestration ---

test('fold-in ack: commits the message and releases the busy gate', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  const pendingTs = r.published[0].ts;

  await run.deliver('skip the rest', true);

  assert.equal(r.delivered.length, 1, 'the replay echo commits the pending message');
  assert.equal(r.delivered[0].messageTs, pendingTs, 'carries the pending row key it replaces');
  assert.ok(r.delivered[0].committedTs, 'and the new order key the client re-keys the row to');
  assert.equal(r.delivered[0].sessionId, SESSION);
  assert.deepEqual(r.unmarked, ['web_1'], 'the consumption commit removes the platform marker');
  assert.deepEqual(r.track, [+1, -1], 'folded in ⇒ the running turn owns the reply, gate released');
});

test('the commit lands before the delivered ack — a refetch triggered by it must find the record', async () => {
  const run = fakeRun();
  const order: string[] = [];
  const r = recorder({
    commitPending: async () => {
      order.push('ledger');
      order.push('history');
      return { committedTs: 'T-commit' };
    },
    publishDelivered: () => order.push('delivered'),
  }, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  await run.deliver('skip the rest', true);

  assert.deepEqual(order, ['ledger', 'history', 'delivered']);
});

// --- Post-result, seen from orchestration ---

test('post-result ack holds the gate; the spontaneous turn is streamed and then seals it', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  await run.deliver('skip the rest', false);
  assert.equal(r.delivered.length, 1, 'still committed at the echo');
  assert.deepEqual(r.track, [+1], 'gate HELD — the reply has not arrived yet');

  // The CLI's own turn now speaks; the ledger observer registered at inject time captures it.
  await run.backgroundAssistantText('EARLY-STOP');
  assert.deepEqual(r.streamed, ['EARLY-STOP'], 'reply reached the channel output stream');
  const assistantRows = r.history.filter((h) => h.kind === 'assistant');
  assert.equal(assistantRows.length, 1, 'reply persisted to the transcript');
  assert.equal(assistantRows[0].text, 'EARLY-STOP');
  assert.deepEqual(
    r.history.map((h) => h.kind), ['user', 'assistant'],
    'the reply the message actually caused is recorded BELOW it',
  );
  assert.ok(
    r.status.some((s) => s.running === true),
    'the session is re-marked running — a spontaneous turn is real work',
  );

  await run.backgroundResult({ pendingBackgroundTasks: 0 });
  assert.ok(r.status.some((s) => s.running === false), 'sealed idle when the spontaneous turn ends');
  assert.deepEqual(r.track, [+1, -1], 'busy gate released exactly once');
});

test('post-result continuation forwards context usage to the session persistence seam', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  await run.deliver('skip the rest', false);

  await run.backgroundContextUsage({
    usedTokens: 500, contextWindow: 1_000_000, percent: 0.05, accuracy: 'exact',
  });

  assert.deepEqual(r.contexts, [{
    sessionId: SESSION,
    channel: CHANNEL,
    usage: { usedTokens: 500, contextWindow: 1_000_000, percent: 0.05, accuracy: 'exact' },
  }]);
});

test('post-result continuation routes tool calls to the transcript too', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  await run.deliver('skip the rest', false);

  await run.backgroundToolUse('remote_bash', { device: 'hub', command: 'echo hi' });

  const toolRows = r.history.filter((h) => h.kind === 'tool');
  assert.equal(toolRows.length, 1);
  assert.equal(toolRows[0].toolName, 'remote_bash');
  assert.equal(toolRows[0].toolDevice, 'hub');
  assert.ok(r.published.some((p) => p.role === 'tool'
    && p.toolName === 'remote_bash' && p.toolDevice === 'hub'));
});

test('a reply still going when the wait cap fires keeps being recorded, streamed and sealed', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);
    await run.deliver('skip the rest', false);
    await run.backgroundAssistantText('stopping the job');

    // Ten minutes after the message was sent, the reply is still being written.
    await vi.advanceTimersByTimeAsync(5001);
    assert.deepEqual(r.track, [+1], 'a restart waits for a reply in progress, however long it takes');

    await run.backgroundToolUse('remote_bash', { device: 'hub', command: 'nvidia-smi' });
    await run.backgroundAssistantText('both GPUs are free');
    assert.deepEqual(
      r.history.filter((h) => h.kind !== 'user').map((h) => h.text || h.toolName),
      ['stopping the job', 'remote_bash', 'both GPUs are free'],
      'rows after the cap are recorded like the ones before it',
    );
    assert.deepEqual(r.streamed, ['stopping the job', 'both GPUs are free'], 'and still streamed');

    await run.backgroundResult({ pendingBackgroundTasks: 0 });
    assert.equal(r.status.at(-1)?.running, false, 'the reply\'s end still seals the session idle');
    assert.deepEqual(r.track, [+1, -1], 'and its end releases the gate, once');
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    assert.deepEqual(r.track, [+1, -1]);
  } finally {
    vi.useRealTimers();
  }
});

test('a message waiting behind a long foreground turn keeps the gate until its reply ends', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    run.phase = 'foreground';
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);

    // One long tool call: the model cannot read the message before the turn is over.
    await vi.advanceTimersByTimeAsync(20_000);
    assert.deepEqual(r.track, [+1], 'the wait has not started: the turn is still running');
    assert.deepEqual(r.delivered, [], 'and the message still shows as unread');

    await run.endForeground();
    await vi.advanceTimersByTimeAsync(4_000);
    await run.deliver('skip the rest', false);
    await vi.advanceTimersByTimeAsync(4_000);
    await run.backgroundToolUse('remote_bash', { device: 'hub', command: 'make' });
    await vi.advanceTimersByTimeAsync(20_000);
    assert.deepEqual(r.track, [+1], 'the reply is one long tool call: still in progress');

    await run.backgroundResult({ pendingBackgroundTasks: 0 });
    assert.deepEqual(r.track, [+1, -1]);
    assert.deepEqual(r.history.filter((h) => h.kind === 'user').map((h) => h.text), ['skip the rest']);
  } finally {
    vi.useRealTimers();
  }
});

test('a message never read after its turn ended still releases the gate', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    run.phase = 'foreground';
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);
    await vi.advanceTimersByTimeAsync(20_000);
    await run.endForeground();

    // A background subagent speaks with no turn open: that is not the reply.
    await vi.advanceTimersByTimeAsync(4_000);
    await run.backgroundAssistantText('notes', 'sonnet', { parentToolUseId: 'toolu_1' });
    assert.deepEqual(r.track, [+1]);
    await vi.advanceTimersByTimeAsync(1_001);
    assert.deepEqual(r.track, [+1, -1], 'a full wait after the turn, and no longer');
    assert.deepEqual(r.history.filter((h) => h.kind === 'user').map((h) => h.text), ['skip the rest'], 'and it is not lost');
  } finally {
    vi.useRealTimers();
  }
});

test('a message read whose reply never starts, or falls silent for good, releases the gate', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);
    await vi.advanceTimersByTimeAsync(4_000);
    await run.deliver('skip the rest', false);
    await vi.advanceTimersByTimeAsync(4_000);
    assert.deepEqual(r.track, [+1], 'being read starts a new wait, for the reply');
    await vi.advanceTimersByTimeAsync(1_001);
    assert.deepEqual(r.track, [+1, -1], 'no reply came');

    await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'and now', messageId: 'web_2' });
    await run.deliver('and now', false);
    await run.backgroundAssistantText('working on it');
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    await run.backgroundAssistantText('still here');
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    assert.deepEqual(r.track, [+1, -1, +1], 'every sign of life renews the bound');
    await vi.advanceTimersByTimeAsync(60 * 1000 + 1);
    assert.deepEqual(r.track, [+1, -1, +1, -1], 'an hour of silence is a wedged process');
  } finally {
    vi.useRealTimers();
  }
});

test('a run nobody records is not injected into — the message takes the queue instead', async () => {
  const run = fakeRun();
  run.transcriptRecorded = false;
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), false);
  assert.deepEqual(run.injectedTexts, [], 'nothing was written to the backend');
  assert.deepEqual(r.published, [], 'and nothing surfaced');
});

test('busy gate is released exactly once even if ack and continuation result both fire', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  await run.deliver('skip the rest', true);
  await run.backgroundResult({ pendingBackgroundTasks: 0 });
  await run.backgroundResult({ pendingBackgroundTasks: 0 });

  assert.deepEqual(r.track, [+1, -1], 'single-fire release — no double decrement');
});

test('a second injection into the same live turn is surfaced and committed independently', async () => {
  const run = fakeRun();
  const r = recorder({}, run);

  assert.equal(await tryInjectIntoLiveTurn(r.deps, baseCtx), true);
  assert.equal(await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'and one more', messageId: 'web_2' }), true);

  assert.deepEqual(run.injectedTexts, ['skip the rest', 'and one more']);
  const pendingRows = r.published.filter((p) => p.role === 'user');
  assert.equal(pendingRows.length, 2);
  assert.ok(pendingRows.every((p) => p.pending === true), 'both are pending while the model has read neither');
  assert.deepEqual(r.track, [+1, +1]);

  await run.deliver('skip the rest', true);
  await run.deliver('and one more', true);
  assert.equal(r.delivered.length, 2, 'each injected message gets its own commit');
  assert.deepEqual(
    r.history.map((h) => h.text), ['skip the rest', 'and one more'],
    'committed in the order the model read them',
  );
  assert.notEqual(r.delivered[0].committedTs, r.delivered[1].committedTs, 'each carries its own order key');
  assert.deepEqual(r.track, [+1, +1, -1, -1]);
});

// --- Never consumed: the message must still enter the record, at the point it stopped being pending ---

test('new injections use the wait cap from the current runtime settings', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({}, run);

    liveSettings.injectWaitMaxS = 1;
    await tryInjectIntoLiveTurn(r.deps, baseCtx);
    liveSettings.injectWaitMaxS = 3;
    await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'second message', messageId: 'web_2' });

    await vi.advanceTimersByTimeAsync(1_000);
    assert.deepEqual(r.history.map((entry) => entry.text), ['skip the rest']);
    assert.deepEqual(r.track, [+1, +1, -1]);

    await vi.advanceTimersByTimeAsync(2_000);
    assert.deepEqual(r.history.map((entry) => entry.text), ['skip the rest', 'second message']);
    assert.deepEqual(r.track, [+1, +1, -1, -1]);
  } finally {
    vi.useRealTimers();
  }
});

test('a message the backend never consumed is committed when the injection window closes', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);
    const pendingTs = r.published[0].ts;
    assert.deepEqual(r.history, []);

    await vi.advanceTimersByTimeAsync(5001);

    assert.equal(r.history.length, 1, 'a message the user really sent is never silently lost');
    assert.equal(r.history[0].text, 'skip the rest');
    assert.equal(r.ledger.length, 1, 'and it takes its ledger turn with it');
    assert.equal(r.delivered.length, 1, 'the client is told to stop showing it as pending');
    assert.equal(r.delivered[0].messageTs, pendingTs);
    assert.equal(r.delivered[0].committedTs, r.history[0].ts, 'it enters the record where it stopped being pending');
    assert.deepEqual(r.unmarked, ['web_1'], 'window seal removes the marker too');
    assert.deepEqual(r.track, [+1, -1]);
  } finally {
    vi.useRealTimers();
  }
});

test('an adapter undelivered ack keeps the message unsent, exactly once', async () => {
  const run = fakeRun({ backend: 'pi' });
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  const pendingTs = r.published[0].ts;

  await run.undeliver('skip the rest');
  await run.undeliver('skip the rest');

  assert.deepEqual(r.history, [], 'the model never read it, so the conversation does not hold it');
  assert.deepEqual(r.ledger, []);
  assert.deepEqual(r.delivered, []);
  assert.deepEqual(r.unsent, [{ sessionId: SESSION, channel: CHANNEL, pendingId: 'pin-1', messageTs: pendingTs }]);
  assert.deepEqual(r.unmarked, ['web_1'], 'the platform marker comes off once');
  assert.deepEqual(r.track, [+1, -1], 'the busy gate is released once');
});

// --- A run that ends before the model read its message ---

test('a stopped run leaves its unread message unsent instead of committing it', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);

    await run.close('cancelled');
    await vi.advanceTimersByTimeAsync(5001);

    assert.deepEqual(r.history, [], 'the wait cap does not commit it afterwards either');
    assert.deepEqual(r.delivered, []);
    assert.deepEqual(r.unsent.map((ev) => ev.pendingId), ['pin-1']);
    assert.deepEqual(r.track, [+1, -1]);
  } finally {
    vi.useRealTimers();
  }
});

test('a run that ends any other way leaves its unread message to the wait cap', async () => {
  vi.useFakeTimers();
  try {
    const run = fakeRun();
    const r = recorder({ maxWaitMs: 5000 }, run);
    await tryInjectIntoLiveTurn(r.deps, baseCtx);

    // A failed turn can leave a live process that still reads the message later.
    await run.close('failed');
    assert.deepEqual(r.unsent, []);
    assert.deepEqual(r.track, [+1], 'still waiting');

    await vi.advanceTimersByTimeAsync(5001);
    assert.deepEqual(r.history.map((h) => h.text), ['skip the rest']);
    assert.deepEqual(r.track, [+1, -1]);
  } finally {
    vi.useRealTimers();
  }
});

test('a read message still awaiting its reply is released when its run is stopped', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  await run.deliver('skip the rest', false);

  await run.close('cancelled');

  assert.deepEqual(r.history.map((h) => h.text), ['skip the rest'], 'it was read, so it stays committed');
  assert.deepEqual(r.unsent, []);
  assert.deepEqual(r.track, [+1, -1], 'the reply it waited on will not come');
});

test('stopping one run leaves another run\'s unread message alone', async () => {
  const first = fakeRun();
  const r = recorder({}, first);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  const second = fakeRun();
  runRegistry.remove(REGISTRY_KEY);
  runRegistry.register({
    channel: CHANNEL, executionId: null, registryKey: REGISTRY_KEY, kind: 'local',
    kill: () => true, backend: second.backend, run: second as any, trackSessionId: SESSION,
  });
  await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'wiring please', messageId: 'web_2' });

  await second.close('cancelled');

  assert.deepEqual(r.unsent.map((ev) => ev.pendingId), ['pin-2']);
  assert.deepEqual(r.track, [+1, +1, -1]);
});

test('a system-authored message is committed rather than left for the user to resend', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, {
    ...baseCtx, text: 'worker finished', systemOrigin: 'agent-result',
  });

  await run.close('cancelled');

  assert.deepEqual(r.history.map((h) => h.text), ['worker finished']);
  assert.deepEqual(r.unsent, []);
});

test('a message whose record cannot be kept unsent is committed rather than lost', async () => {
  const run = fakeRun();
  const r = recorder({ setAsideUnsent: async () => false }, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  await run.close('cancelled');

  assert.deepEqual(r.history.map((h) => h.text), ['skip the rest']);
  assert.deepEqual(r.unsent, []);
  assert.deepEqual(r.track, [+1, -1]);
});

test('a spontaneous turn ending with an injection still outstanding commits it too', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);
  await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'and one more', messageId: 'web_2' });
  await run.deliver('skip the rest', false);
  assert.equal(r.history.length, 1, 'only the consumed one is committed so far');

  // The turn results with the second message never echoed (process death delivers the same edge).
  await run.backgroundResult({ pendingBackgroundTasks: 0 });

  assert.deepEqual(r.history.map((h) => h.text), ['skip the rest', 'and one more']);
  assert.equal(r.ledger.length, 2, 'ledger turns keep pace with the user records');
  assert.equal(r.delivered.length, 2);
});

test('an ack from a later run commits its injection while an earlier run\'s injection still waits', async () => {
  const first = fakeRun();
  const r = recorder({}, first);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  // The first run ends without reading its message; the next turn opens a new run on the channel.
  const second = fakeRun();
  runRegistry.remove(REGISTRY_KEY);
  runRegistry.register({
    channel: CHANNEL, executionId: null, registryKey: REGISTRY_KEY, kind: 'local',
    kill: () => true, backend: second.backend, run: second as any, trackSessionId: SESSION,
  });
  await tryInjectIntoLiveTurn(r.deps, { ...baseCtx, text: 'wiring please', messageId: 'web_2' });
  await second.deliver('wiring please', true);

  assert.deepEqual(r.history.map((h) => h.text), ['wiring please']);
  assert.equal(r.delivered.length, 1, 'the second run\'s ack reaches the ledger');
  assert.equal(r.delivered[0].pendingId, 'pin-2');
});

test('a committed message is never committed twice, whatever fires afterwards', async () => {
  const run = fakeRun();
  const r = recorder({}, run);
  await tryInjectIntoLiveTurn(r.deps, baseCtx);

  await run.deliver('skip the rest', false);
  await run.deliver('skip the rest', false);
  await run.backgroundResult({ pendingBackgroundTasks: 0 });
  await run.backgroundResult({ pendingBackgroundTasks: 0 });

  assert.equal(r.history.filter((h) => h.kind === 'user').length, 1, 'one send, one record');
  assert.equal(r.ledger.length, 1);
  assert.equal(r.delivered.length, 1);
});
