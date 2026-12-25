import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { CLAUDE_SELECTION, seedSelections } from './selection-fixture.js';

const { mockStartRun } = vi.hoisted(() => ({ mockStartRun: vi.fn() }));

vi.mock('@domain/runs/service.js', () => ({
  startRun: (...args: unknown[]) => mockStartRun(...args),
}));

import type { AgentResult } from '../../src/core/types/agent-types.js';
import type { AgentRun } from '../../src/domain/runs/run.js';
import type { RunEvent } from '../../src/domain/runs/events.js';
import type { RunObserver } from '../../src/domain/runs/request.js';
import { Capability } from '../../src/agent-adapter/capabilities.js';
import { openTurn, type TurnInput } from '../../src/orchestration/turn/turn.js';
import { getOrchestrationRuntime, setOrchestrationRuntime } from '../../src/orchestration/runtime.js';
import { conversationLedger } from '../../src/store/conversation-ledger-repo.js';
import { sessionHolds } from '../../src/core/session-holds.js';
import { MockAdapter } from '../../src/platform/testing.js';

function agentResult(partial: Partial<AgentResult> = {}): AgentResult {
  return {
    finalOutput: 'ok', total_cost_usd: 0, num_turns: 1,
    pendingBackgroundTasks: 0, undeliveredBackgroundTasks: 0,
    ...partial,
  } as AgentResult;
}

/** The slice of `AgentRun` a turn touches. `capabilities` decides whether a hold is even possible. */
function fakeRun(result: Promise<AgentResult>, capabilities = new Set<Capability>()): AgentRun {
  return {
    id: 'run-turn', executionId: 'exec-turn', status: 'running', phase: 'foreground', numTurns: null,
    backendSessionId: 'backend-turn', capabilities, result, settled: result,
    steer: async () => 'refused', respondToDialog: () => false, cancel: () => {},
    subscribe: () => () => {}, transcriptRecorded: false, backgroundRendered: false, markTranscriptRecorded: () => {},
    claimBackgroundRender: () => {}, ingestExternal: () => false,
  } as unknown as AgentRun;
}

const FAKE_REQUEST = {
  request: {
    runId: 'run-turn',
    session: { sessionId: 's', backendSessionId: null, engineKey: 'c'},
    selection: CLAUDE_SELECTION, spec: {} as any, prompt: { text: 'hello', attachments: [] },
    context: { channel: 'c', project: 'general', trigger: 'user' }, policy: {} as any,
  } as any,
  backendPrompt: 'hello',
};

interface Harness {
  adapter: MockAdapter;
  statuses: Array<{ running: boolean; backgroundRunning?: boolean }>;
  /** Run observers `startRun` was handed — index 0 is the Turn's foreground observer. */
  observers: RunObserver[];
  leaseReleases: number;
}

let restoreBus: unknown;
let restoreDebug: string | undefined;

beforeEach(() => {
  seedSelections();
  mockStartRun.mockReset();
  // Same pin as turn-golden: an ambient DEBUG adds a fire-and-forget history write.
  restoreDebug = process.env.DEBUG;
  delete process.env.DEBUG;
});

afterEach(() => {
  setOrchestrationRuntime({ bus: restoreBus as never });
  if (restoreDebug === undefined) delete process.env.DEBUG;
  else process.env.DEBUG = restoreDebug;
  vi.restoreAllMocks();
});

function harness(): Harness {
  const h: Harness = { adapter: new MockAdapter(), statuses: [], observers: [], leaseReleases: 0 };
  restoreBus = getOrchestrationRuntime().bus;
  setOrchestrationRuntime({ bus: {
    publish: (event: any) => {
      if (event.type === 'session.status') {
        h.statuses.push({ running: event.running, backgroundRunning: event.backgroundRunning });
      }
    },
    subscribe: () => ({ unsubscribe() {} }),
  } as never });
  return h;
}

function turnInput(h: Harness, channel: string, overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    channel,
    adapter: h.adapter as never,
    threadAnchorId: null,
    session: {
      sessionId: `track-${channel}`, backendSessionId: null, projectId: 'general',
      lease: { release: () => { h.leaseReleases += 1; } },
    },
    user: { text: 'hello' },
    ledger: null,
    trigger: 'user',
    prepareRequest: async () => FAKE_REQUEST,
    ...overrides,
  } as TurnInput;
}

/** Record the observers and hand back the fake run. */
function answerWith(h: Harness, run: () => AgentRun): void {
  mockStartRun.mockImplementation((_request: unknown, observers: RunObserver[]) => {
    h.observers.push(...observers);
    return run();
  });
}

// ── 1. `ledger: null` — the ask-user-resume shape ────────────────────────────

test('a turn with ledger:null opens and completes no conversation-ledger turn', async () => {
  const h = harness();
  const init = vi.spyOn(conversationLedger, 'initAndBeginTurn');
  const complete = vi.spyOn(conversationLedger, 'completeTurn');
  answerWith(h, () => fakeRun(Promise.resolve(agentResult())));

  await openTurn(turnInput(h, 'slack:C-turn-noledger', { ledger: null }));

  assert.equal(init.mock.calls.length, 0, 'no ledger turn is opened');
  assert.equal(complete.mock.calls.length, 0, 'and none is completed');
  // The rest of the turn still happened: status posted + sealed, busy bracket closed, lease dropped.
  assert.equal(h.adapter.posted.length, 1);
  assert.equal(h.adapter.updated.length >= 1, true);
  assert.deepEqual(h.statuses.map((s) => s.running), [true, false]);
  assert.equal(h.leaseReleases, 1, 'the lease is released exactly once');
});

// ── 2. statusPrefix — the edit-retry shape ───────────────────────────────────

// ── 3. a background hold takes the session over ──────────────────────────────

test('when a background hold takes over, openTurn resolves and publishes no running:false', async () => {
  const h = harness();
  const channel = 'web:C-turn-hold';
  const sessionId = `track-${channel}`;
  answerWith(h, () => fakeRun(
    Promise.resolve(agentResult({ pendingBackgroundTasks: 1 })),
    new Set([Capability.BackgroundContinuation]),
  ));

  // openTurn resolving at all IS the assertion that the hold does not block the turn.
  await expect(openTurn(turnInput(h, channel))).resolves.toBeUndefined();

  assert.deepEqual(
    h.statuses,
    [{ running: true, backgroundRunning: undefined }, { running: true, backgroundRunning: true }],
    'running:true, then the hold’s running+background — and no idle seal',
  );
  // The hold owns the seal. Firing it (what Stop does) is what ends the session.
  sessionHolds.stopHolds(sessionId);
  assert.deepEqual(h.statuses.at(-1), { running: false, backgroundRunning: false });
});

// ── 4. prepareRequest throws ─────────────────────────────────────────────────

test('a request that cannot be assembled still releases the lease, seals and publishes running:false', async () => {
  const h = harness();
  await openTurn(turnInput(h, 'slack:C-turn-prepfail', {
    prepareRequest: async () => { throw new Error('prepare exploded'); },
  }));

  assert.equal(mockStartRun.mock.calls.length, 0, 'no run was opened');
  assert.equal(h.leaseReleases, 1, 'the lease is released by the turn’s finally');
  assert.deepEqual(h.statuses.map((s) => s.running), [true, false], 'the busy bracket is closed');
  // handleAgentError seals the status message and posts the error body as a new message.
  assert.equal(h.adapter.updated.length >= 1, true, 'the status message was sealed');
  assert.equal(
    h.adapter.posted.some((p: any) => String(p.content.text).includes('prepare exploded')),
    true,
    'the error body reached the channel',
  );
});

// ── 5. The platform being unreachable does not lose the turn ─────────────────
//    (2026-09-14: Feishu TLS disconnects turned the opening status post into a process-level
//    unhandledRejection and the user's message into nothing.)

function watchUnhandled(context: { onTestFinished: (fn: () => void) => void }): unknown[] {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  context.onTestFinished(() => { process.off('unhandledRejection', onUnhandled); });
  return unhandled;
}

test('the status message post failing does not lose the turn: the run opens, the reply lands, nothing is edited', async (context) => {
  const unhandled = watchUnhandled(context);
  const h = harness();
  h.adapter.failPostMessageCount = 1; // the very first post is the status message
  answerWith(h, () => {
    h.observers[0].onEvent({ type: 'assistant_text', text: 'the reply', phase: 'foreground' } as RunEvent);
    return fakeRun(Promise.resolve(agentResult({ sessionId: 'backend-nostatus' })));
  });

  await openTurn(turnInput(h, 'slack:C-turn-nostatus'));

  assert.equal(mockStartRun.mock.calls.length, 1, 'the run opened despite the failed status post');
  assert.deepEqual(h.statuses.map((s) => s.running), [true, false], 'the busy bracket is closed');
  assert.equal(h.adapter.updated.length, 0, 'nothing is edited against a message that was never posted');
  assert.equal(
    h.adapter.posted.some((p) => String(p.content.text).includes('the reply')),
    true,
    'the reply still reached the channel through the output stream',
  );
  assert.equal(h.leaseReleases, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test('a seal the platform cannot take is logged, not escalated: a successful turn stays successful', async (context) => {
  const unhandled = watchUnhandled(context);
  const h = harness();
  h.adapter.failUpdateMessageCount = 1_000; // every status edit (cancel button, seal) fails
  answerWith(h, () => fakeRun(Promise.resolve(agentResult({ sessionId: 'backend-noseal' }))));

  await openTurn(turnInput(h, 'slack:C-turn-noseal'));

  assert.deepEqual(h.statuses.map((s) => s.running), [true, false]);
  assert.equal(
    h.adapter.posted.some((p) => String(p.content.text).includes('transient failure')),
    false,
    'no error body was posted for a seal failure',
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

// ── platform round trips do not serialize the turn ───────────────────────────

import { isTurnTrackingPending } from '../../src/orchestration/turn/turn-tracking.js';

test('the status post runs while the request is prepared, and lands before the run starts', async () => {
  const h = harness();
  const order: string[] = [];
  let landPost!: () => void;
  const postGate = new Promise<void>((resolve) => { landPost = resolve; });
  const post = h.adapter.postMessage.bind(h.adapter);
  h.adapter.postMessage = async (...args: Parameters<typeof post>) => {
    order.push('post:start');
    await postGate;
    const ref = await post(...args);
    order.push('post:landed');
    return ref;
  };
  answerWith(h, () => { order.push('startRun'); return fakeRun(Promise.resolve(agentResult())); });

  await openTurn(turnInput(h, 'slack:C-turn-overlap', {
    prepareRequest: async () => { order.push('prepare'); landPost(); return FAKE_REQUEST; },
  }));

  assert.deepEqual(order, ['post:start', 'prepare', 'post:landed', 'startRun']);
  const posted = h.adapter.posted[0]!;
  assert.ok(posted, 'the status message was posted');
  assert.ok(h.adapter.updated.length >= 1, 'the status message the run edits is the posted one');
});

test('the channel lock is released before the Cancel-button edit round trip', async () => {
  const h = harness();
  const channel = 'slack:C-turn-lock';
  const pendingDuringEdit: boolean[] = [];
  const update = h.adapter.updateMessage.bind(h.adapter);
  let edits = 0;
  h.adapter.updateMessage = async (...args: Parameters<typeof update>) => {
    if (edits++ === 0) pendingDuringEdit.push(isTurnTrackingPending(channel));
    return update(...args);
  };
  vi.spyOn(conversationLedger, 'initAndBeginTurn').mockResolvedValue({ turn: {} as never, turnIndex: 0 });
  vi.spyOn(conversationLedger, 'setStatusMessageTs').mockResolvedValue();
  answerWith(h, () => fakeRun(Promise.resolve(agentResult())));

  await openTurn(turnInput(h, channel, { ledger: { userMessageTs: 'u-lock' } }));

  assert.deepEqual(pendingDuringEdit, [false], 'tracking (and its mutation lock) ended before the first edit');
});

test('a status post that lands after the ledger turn opened is recorded on it', async () => {
  const h = harness();
  vi.spyOn(conversationLedger, 'initAndBeginTurn').mockResolvedValue({ turn: {} as never, turnIndex: 0 });
  const recorded = vi.spyOn(conversationLedger, 'setStatusMessageTs').mockResolvedValue();
  answerWith(h, () => fakeRun(Promise.resolve(agentResult())));

  await openTurn(turnInput(h, 'slack:C-turn-ts', { ledger: { userMessageTs: 'u-ts' } }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(recorded.mock.calls.length, 1);
  assert.equal(recorded.mock.calls[0]![0], 'slack:C-turn-ts');
  assert.equal(recorded.mock.calls[0]![1], 'u-ts');
  assert.ok(recorded.mock.calls[0]![2], 'the posted message id');
});
