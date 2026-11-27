import { test } from 'vitest';
import assert from 'node:assert/strict';
import { AgentRunner } from '../../src/orchestration/agent-runner.js';
import { acceptUserMessage, emitTurnProgress } from '../../src/orchestration/turn/turn.js';
import { persistSessionContextUsage } from '../../src/orchestration/transcript-sink.js';
import { conduitQueues, enqueue } from '../../src/orchestration/conduit-queue.js';
import { MockAdapter } from '../../src/platform/testing.js';

// ── helpers ──────────────────────────────────────────────────────────────────

let _seq = 0;
function freshChannel() { return `ar-test-${++_seq}`; }

function makeCtx(overrides: Record<string, any> = {}) {
  const channel = overrides.channel ?? freshChannel();
  return {
    message: { ref: { conduit: channel, messageId: 'M1', threadId: null }, text: 'hi', isBot: false, files: [], subtype: undefined } as any,
    channel,
    adapter: new MockAdapter() as any,
    threadAnchorId: null,
    hasFiles: false,
    userMessage: 'hi',
    agentMessage: 'hi',
    ...overrides,
  };
}

test('persistSessionContextUsage writes before publishing the same timestamped snapshot', async () => {
  const order: string[] = [];
  let stored: any = null;
  let published: any = null;

  await persistSessionContextUsage(
    {
      sessionId: 's-context', channel: 'web:context',
      usage: { usedTokens: 60000, contextWindow: 200000, percent: 30, accuracy: 'estimate' },
    },
    {
      now: () => '2026-07-27T12:00:00.000Z',
      update: async (name, updates) => { order.push(`store:${name}`); stored = updates.contextUsage; },
      publish: (snapshot) => { order.push('publish'); published = snapshot; },
    },
  );

  assert.deepEqual(order, ['store:s-context', 'publish']);
  assert.deepEqual(stored, {
    usedTokens: 60000, contextWindow: 200000, percent: 30,
    accuracy: 'estimate', updatedAt: '2026-07-27T12:00:00.000Z',
  });
  assert.deepEqual(published, {
    sessionId: 's-context', channel: 'web:context', ...stored,
  });
});

// ── acceptUserMessage: what a turn's opening message records, publishes and titles ───────────

function acceptRecorder() {
  const appended: any[] = [];
  const published: any[] = [];
  const labelled: { sessionId: string; text: string }[] = [];
  return {
    appended, published, labelled,
    deps: {
      appendUser: (sessionId: string, opts: any) => appended.push({ sessionId, ...opts }),
      publishMessage: (event: any) => published.push(event),
      ensureLabel: (sessionId: string, text: string) => labelled.push({ sessionId, text }),
      now: () => '2026-09-14T00:00:00.000Z',
    },
  };
}

test('acceptUserMessage records a typed turn, publishes it and titles the session from it', () => {
  const r = acceptRecorder();
  acceptUserMessage({
    sessionId: 's1', channel: 'web:s1', text: 'run the probe', attachments: undefined,
  }, r.deps as any);

  assert.equal(r.appended[0].text, 'run the probe');
  assert.equal('systemOrigin' in r.appended[0], false);
  assert.equal(r.published[0].role, 'user');
  assert.equal(r.published[0].systemOrigin, undefined);
  assert.deepEqual(r.labelled, [{ sessionId: 's1', text: 'run the probe' }]);
  assert.equal(r.appended[0].ts, r.published[0].ts, 'one ts, so the live row and the record dedupe');
});

test('acceptUserMessage tags a system-authored turn and never lets it title the session', () => {
  const r = acceptRecorder();
  acceptUserMessage({
    sessionId: 's1', channel: 'web:s1', text: '<system-reminder>\n[Task done] #ab12 is complete.\n</system-reminder>',
    attachments: undefined, systemOrigin: 'task-callback',
  }, r.deps as any);

  assert.equal(r.appended[0].systemOrigin, 'task-callback');
  assert.equal(r.published[0].systemOrigin, 'task-callback');
  // A session woken by a callback would otherwise be named "[Task done] The task you dispatched…",
  // which is neither what the user asked for nor recognisable in the rail.
  assert.deepEqual(r.labelled, []);
});

// ── emitTurnProgress: real agent-turn delta for the S4 chat composer ─────────

test('emitTurnProgress publishes numTurns + updates the live execution on a numeric num_turns', () => {
  const calls: { setNumTurns: number[]; publish: number[] } = { setNumTurns: [], publish: [] };
  emitTurnProgress(
    { sessionId: 's1', channel: 'C1', executionId: 'E1', setNumTurns: (n) => calls.setNumTurns.push(n), publish: (n) => calls.publish.push(n) },
    { num_turns: 4 },
  );
  assert.deepEqual(calls.setNumTurns, [4]);
  assert.deepEqual(calls.publish, [4]);
});

test('emitTurnProgress is a no-op when num_turns is missing / non-numeric', () => {
  const calls: number[] = [];
  const deps = { sessionId: 's1', channel: 'C1', executionId: 'E1', setNumTurns: (n: number) => calls.push(n), publish: (n: number) => calls.push(n) };
  emitTurnProgress(deps, {});
  emitTurnProgress(deps, { num_turns: null });
  emitTurnProgress(deps, { num_turns: 'x' as any });
  assert.deepEqual(calls, []);
});

test('emitTurnProgress skips publish when there is no sessionId, and skips setNumTurns when no executionId', () => {
  const set: number[] = []; const pub: number[] = [];
  // No sessionId → nothing published, but the live execution can still be updated.
  emitTurnProgress({ sessionId: null, channel: 'C1', executionId: 'E1', setNumTurns: (n) => set.push(n), publish: (n) => pub.push(n) }, { num_turns: 2 });
  assert.deepEqual(set, [2]);
  assert.deepEqual(pub, []);
  // No executionId → nothing to update on the live registry, but still published.
  set.length = 0; pub.length = 0;
  emitTurnProgress({ sessionId: 's1', channel: 'C1', executionId: null, setNumTurns: (n) => set.push(n), publish: (n) => pub.push(n) }, { num_turns: 2 });
  assert.deepEqual(set, []);
  assert.deepEqual(pub, [2]);
});

// ── (a) hourglass reaction when channel already has a queue ──────────────────

test('(a) route() calls addReaction(hourglass) when channel already has a queue', async () => {
  const channel = freshChannel();
  // Create a never-resolving fake prior queue entry to simulate an active queue
  const { promise, resolve: unlockPrior } = (() => {
    let res!: () => void;
    const p = new Promise<void>(r => { res = r; });
    return { promise: p, resolve: res };
  })();
  // Pre-seed conduitQueues for the channel by enqueuing a blocking task
  enqueue(channel, () => promise);

  const enqueueCalls: string[] = [];
  const enqueueFns: Array<() => Promise<void>> = [];
  const trackCalls: number[] = [];
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (ch, fn) => { enqueueCalls.push(ch); enqueueFns.push(fn); return true; },
    track: (d) => { trackCalls.push(d); },
    execute: async () => {},
  });

  const adapter = new MockAdapter();
  const ctx = makeCtx({ channel, adapter });
  await runner.route(ctx as any);

  // Verify markQueued was called (MockAdapter records marksQueued)
  // assert that the runner called markQueued with the correct ref
  assert.equal(adapter.marksQueued.length, 1, 'markQueued was called once');
  assert.equal(adapter.marksQueued[0].ref.conduit, channel, 'markQueued called with correct channel');
  assert.equal(adapter.marksQueued[0].ref.messageId, 'M1', 'markQueued called with correct messageId');

  assert.equal(enqueueCalls.length, 1, 'enqueue was called for the channel');
  assert.equal(enqueueCalls[0], channel);
  assert.equal(adapter.marksUnqueued.length, 0, 'marker stays while its turn is pending');

  await enqueueFns[0]();
  assert.deepEqual(adapter.marksUnqueued, [{ ref: { conduit: channel, messageId: 'M1' } }], 'turn completion removes the marker');

  // Clean up: unblock the prior queue and drain
  unlockPrior();
  const tail = conduitQueues.get(channel);
  if (tail) await tail;
});

// ── (a2) mid-turn injection takes precedence over the queue ──────────────────

test('(a) queued marker is removed even when the queued turn fails', async () => {
  const channel = freshChannel();
  let unlockPrior!: () => void;
  const prior = new Promise<void>((resolve) => { unlockPrior = resolve; });
  enqueue(channel, () => prior);

  const enqueueFns: Array<() => Promise<void>> = [];
  const adapter = new MockAdapter();
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (_ch, fn) => { enqueueFns.push(fn); return true; },
    track: () => {},
    execute: async () => { throw new Error('controlled failure'); },
  });
  await runner.route(makeCtx({ channel, adapter }) as any);
  await assert.rejects(enqueueFns[0], /controlled failure/);

  assert.equal(adapter.marksQueued.length, 1);
  assert.equal(adapter.marksUnqueued.length, 1, 'failure cleanup removes the marker exactly once');

  unlockPrior();
  const tail = conduitQueues.get(channel);
  if (tail) await tail;
});

test('(a2) route() injects into the live turn instead of queuing it behind that turn', async () => {
  const channel = freshChannel();
  const { promise, resolve: unlockPrior } = (() => {
    let res!: () => void;
    const p = new Promise<void>(r => { res = r; });
    return { promise: p, resolve: res };
  })();
  enqueue(channel, () => promise); // the channel is busy — today this message would wait

  const enqueueCalls: string[] = [];
  const trackCalls: number[] = [];
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (ch, _fn) => { enqueueCalls.push(ch); return true; },
    track: (d) => { trackCalls.push(d); },
    tryInject: async () => true, // the backend took it into the running turn
  });

  const adapter = new MockAdapter();
  await runner.route(makeCtx({ channel, adapter }) as any);

  assert.equal(enqueueCalls.length, 0, 'an injected message is not queued behind the running turn');
  assert.equal(adapter.marksQueued.length, 0, 'and is never marked queued — it is already in front of the model');
  assert.deepEqual(trackCalls, [], 'the injection path owns its own busy bracket');

  unlockPrior();
  const tail = conduitQueues.get(channel);
  if (tail) await tail;
});

test('(a2) route() falls back to the normal queue when there is no live turn to inject into', async () => {
  const channel = freshChannel();
  const { promise, resolve: unlockPrior } = (() => {
    let res!: () => void;
    const p = new Promise<void>(r => { res = r; });
    return { promise: p, resolve: res };
  })();
  enqueue(channel, () => promise);

  const enqueueCalls: string[] = [];
  const trackCalls: number[] = [];
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (ch, _fn) => { enqueueCalls.push(ch); return true; },
    track: (d) => { trackCalls.push(d); },
    tryInject: async () => false, // no live turn / incapable backend / !command
  });

  const adapter = new MockAdapter();
  await runner.route(makeCtx({ channel, adapter }) as any);

  assert.deepEqual(enqueueCalls, [channel], 'today’s queue behaviour is preserved exactly');
  assert.equal(adapter.marksQueued.length, 1, 'and the queued-message feedback still fires');
  assert.deepEqual(trackCalls, [+1], 'the queued turn takes the busy gate as before');

  unlockPrior();
  const tail = conduitQueues.get(channel);
  if (tail) await tail;
});

test('(a2) a refused live injection reuses its platform download in the queued fallback', async () => {
  const channel = freshChannel();
  const enqueueFns: Array<() => Promise<void>> = [];
  const adapter = new MockAdapter() as any;
  let downloadCalls = 0;
  adapter.downloadFile = async () => {
    downloadCalls += 1;
    return { localPath: '/tmp/slack-F1.txt', mimetype: 'text/plain', name: 'report.txt' };
  };
  let injectedFiles: any | undefined;
  let queuedFiles: any | undefined;
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (_ch, fn) => { enqueueFns.push(fn); return false; },
    track: () => {},
    tryInject: async (_ctx, loadPlatformFiles) => {
      injectedFiles = await loadPlatformFiles();
      return false;
    },
    execute: async (_ctx, _release, loadPlatformFiles) => {
      queuedFiles = await loadPlatformFiles();
    },
  });
  const file = { id: 'F1', name: 'report.txt', mimetype: 'text/plain', url: 'https://files.invalid/F1', conduit: channel };

  await runner.route(makeCtx({
    channel,
    adapter,
    hasFiles: true,
    message: { ref: { conduit: channel, messageId: 'M-file', threadId: null }, text: 'read this', isBot: false, files: [file] },
  }) as any);
  await enqueueFns[0]();

  assert.equal(downloadCalls, 1, 'refusal fallback must not fetch the same platform file twice');
  assert.strictEqual(queuedFiles, injectedFiles, 'both branches consume one route-scoped result');
});

// ── (b) +1 / -1 trackPendingTask via injectable track ────────────────────────

test('(b) route() calls track(+1) then the enqueue fn calls track(-1) in finally', async () => {
  const trackCalls: number[] = [];
  const enqueueFns: Array<() => Promise<void>> = [];
  // Use injectable execute to avoid spawning real Claude
  const runner = new AgentRunner({
    admit: async () => false,
    enqueue: (_ch, fn) => { enqueueFns.push(fn); return false; },
    track: (d) => { trackCalls.push(d); },
    execute: async () => { throw new Error('test-controlled rejection'); },
  });

  const ctx = makeCtx();
  await runner.route(ctx as any);

  // track(+1) must have been called synchronously during route()
  assert.deepEqual(trackCalls, [+1], 'track(+1) called once by route()');
  assert.equal(enqueueFns.length, 1, 'enqueue fn captured');

  // Execute the captured fn — lightweight rejection, track(-1) must run in finally
  try { await enqueueFns[0](); } catch {}

  assert.ok(trackCalls.includes(-1), 'track(-1) called in finally by enqueue fn');
});


test('accepted live injection precedes quota admission and never opens another turn', async () => {
  const order: string[] = [];
  const runner = new AgentRunner({
    admit: async () => { order.push('quota'); return true; },
    tryInject: async () => { order.push('inject'); return true; },
    enqueue: () => { order.push('queue'); return true; },
    execute: async () => { order.push('execute'); },
  });
  await runner.route(makeCtx() as any);
  assert.deepEqual(order, ['inject']);
});

test('a refused or ended live turn falls back to quota admission before opening a turn', async () => {
  const order: string[] = [];
  const runner = new AgentRunner({
    tryInject: async () => { order.push('refused'); return false; },
    admit: async () => { order.push('quota'); return true; },
    enqueue: () => { order.push('queue'); return true; },
  });
  await runner.route(makeCtx() as any);
  assert.deepEqual(order, ['refused', 'quota']);
});

test('a frozen deferred batch cannot be injected or bypass its opening-turn quota gate', async () => {
  const order: string[] = [];
  const runner = new AgentRunner({
    tryInject: async () => { order.push('inject'); return true; },
    admit: async () => { order.push('quota'); return true; },
  });
  await runner.route(makeCtx({ deferredBatch: { id: 'frozen-batch' } }) as any);
  assert.deepEqual(order, ['quota']);
});

test('queued execution rechecks a limit that closes after routing', async () => {
  const queued: Array<() => Promise<void>> = []; let gates = 0; let executions = 0;
  const runner = new AgentRunner({
    admit: async () => ++gates > 1,
    tryInject: async () => false, enqueue: (_ch, fn) => { queued.push(fn); return true; },
    track: () => {}, execute: async () => { executions++; },
  });
  await runner.route(makeCtx() as any);
  assert.equal(queued.length, 1); await queued[0]();
  assert.equal(gates, 2); assert.equal(executions, 0);
});
