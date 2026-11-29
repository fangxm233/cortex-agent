import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { ClaudeAdapter, claudeCompatibilityIdentity } from '../../src/agent-adapter/claude/adapter.js';
import type { ClaudeSpawnCompatibility } from '../../src/agent-adapter/claude/adapter.js';
import { toRunEvent, type RunEvent } from '../../src/agent-adapter/run-events.js';
import type { NormalizedEvent } from '../../src/agent-adapter/normalize/event-types.js';
import type { AgentResult } from '../../src/core/types/agent-types.js';
import { engineSpecFixture } from '../engine-spec-fixture.js';
import { cacheSession, resetCacheTouches } from '../../src/agent-adapter/claude/cache-touch.js';
import { ClaudeEngineSession, type ClaudeEngineSessionHost } from '../../src/agent-adapter/claude/engine.js';
import type { BackgroundTurnSink } from '../../src/agent-adapter/types.js';

afterEach(resetCacheTouches);

/** One turn's worth of Claude stream-json: prose, a tool call, its result, then the turn result. */
const TURN_SCRIPT = [
  { type: 'assistant', message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'hello' }] } },
  {
    type: 'assistant',
    message: { model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
  },
  {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a\nb' }] },
  },
  {
    type: 'result', subtype: 'success', is_error: false,
    num_turns: 2, total_cost_usd: 0.25, session_id: 'engine-equiv', result: 'done',
  },
];

/**
 * A fake CLI child. Each write to stdin (a turn prompt, or an injection) consumes the next entry of
 * `scripts` and replays it on stdout; an exhausted queue writes nothing, which is how a test keeps a
 * turn in flight. `emitLines` stages lines by hand, `failWrites` makes the pipe throw so the
 * session takes its EPIPE path.
 */
function scriptedChild(scripts: unknown[][]) {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.kill = () => true;
  child.failWrites = false;
  child.emitLines = (lines: unknown[]) => {
    for (const line of lines) child.stdout.write(`${JSON.stringify(line)}\n`);
  };
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (...args: any[]) => {
    if (child.failWrites) throw new Error('EPIPE');
    return write(...args);
  };
  const queue = [...scripts];
  child.stdin.on('data', () => {
    const next = queue.shift();
    if (next) setImmediate(() => child.emitLines(next));
  });
  return child;
}

function specFor(
  sessionKey: string, scripts: unknown[][], children: any[] = [],
  extra: Record<string, unknown> = {},
) {
  return engineSpecFixture({
    sessionId: 'engine-equiv',
    sessionKey,
    resume: false,
    captureTranscriptLogs: false,
    processSpawner: (() => {
      const child = scriptedChild(scripts);
      children.push(child);
      return { process: child };
    }) as any,
    ...extra,
  });
}

async function drain<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

// --- (1) The RunEvent stream is the tapped wire record, phased and terminated -------------------

test('Claude open().run() yields the phased RunEvent stream plus a terminal phase', async () => {
  const adapter = new ClaudeAdapter();
  const engine = adapter.open(specFor('engine-equiv', [TURN_SCRIPT]));

  // The raw protocol record this run forwarded is the authority for the phased stream; tapping the
  // run itself keeps the assertion on the wire rather than on the deleted spawn() surface.
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'hi' } as any, {
    awaitBackground: 'none',
    onNormalizedEvent: (event) => raw.push(event),
  });
  const runEvents = await drain(run.events);
  const engineResult = await run.result;
  const settled = await run.settled;

  // Literal Claude stream protocol facts (legacy spawn() parity expectations folded in).
  assert.deepEqual(raw.map((event) => event.type), [
    'assistant_text', 'turn_progress', 'tool_use', 'turn_progress', 'tool_result',
    'cost_record', 'turn_complete',
  ]);
  // Non-trivial: the script really did produce a full turn, not an empty stream.
  assert.ok(raw.some((event) => event.type === 'tool_use'), 'script produced no tool_use');
  assert.ok(raw.some((event) => event.type === 'turn_complete'), 'script produced no turn_complete');

  const expectedResult: AgentResult = {
    sessionId: 'engine-equiv',
    total_cost_usd: 0.25,
    num_turns: 2,
    rateLimited: false,
    rateLimitMessage: null,
    planFilePath: null,
    enteredPlanMode: false,
    exitedPlanMode: false,
    askUserQuestions: [],
    finalOutput: 'hello',
    reportedAccounting: {
      usageReported: false,
      inputTokens: null, outputTokens: null,
      cacheReadTokens: null, cacheCreationTokens: null,
      promptTokens: null, cachedTokens: null, model: null,
    },
    pendingBackgroundTasks: 0,
    undeliveredBackgroundTasks: 0,
  };

  const expected: RunEvent[] = [
    { type: 'engine_started', backendSessionId: 'engine-equiv' },
    // `turn_complete` is the callback stream's terminal MARKER, not a result: the engine drops it
    // and pushes the authoritative `foreground_result` instead, so a run sees exactly one result
    // event for its turn (and it carries the full AgentResult, not the marker's lossy one).
    ...raw
      .filter((event) => event.type !== 'turn_complete')
      .map((event) => toRunEvent(event, 'foreground')),
    { type: 'foreground_result', result: expectedResult },
    { type: 'phase', phase: 'done', pendingBackground: 0, undeliveredBackground: 0 },
  ];
  assert.deepEqual(runEvents, expected);
  assert.deepEqual(engineResult, expectedResult);
  assert.deepEqual(settled, expectedResult);

  await engine.close();
});

const openingEcho = (uuid?: string) => ({
  type: 'user', isReplay: true, uuid, message: { role: 'user', content: 'opening' },
});

async function receiptCheckpoint(events: RunEvent[], expected: RunEvent[]) {
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events.filter((event) => event.type === 'input_consumed'), expected);
}

test.each([undefined, 'opening-entry'])('Claude receipts follow acceptance once, with position %s', async (uuid) => {
  const children: any[] = [];
  const engine = new ClaudeAdapter().open(specFor('opening-receipt', [], children));
  const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  const events: RunEvent[] = [];
  const drained = (async () => { for await (const event of run.events) events.push(event); })();
  await receiptCheckpoint(events, []);
  children[0].emitLines([{ type: 'user', isReplay: true, origin: { kind: 'task-notification' },
    message: { content: '<task-notification>done</task-notification>' } }]);
  await receiptCheckpoint(events, []);
  children[0].emitLines([openingEcho(uuid), openingEcho(uuid)]);
  const expected: RunEvent[] = [{ type: 'input_consumed', backendSessionId: 'engine-equiv',
    ...(uuid ? { position: { before: uuid } } : {}) }];
  await receiptCheckpoint(events, expected);
  const injected = engine.steer({ text: 'follow up' }, 'receipt-injection');
  assert.equal(injected.accepted, true);
  children[0].emitLines([{ ...openingEcho('injected-entry'), message: { content: 'follow up' } }, ...TURN_SCRIPT]);
  await run.result;
  await drained;
  await receiptCheckpoint(events, expected);
  assert.deepEqual(events.filter((event) => event.type === 'injection_delivered'), [{
    type: 'injection_delivered', injectionId: 'receipt-injection', foldedIntoTurn: true,
    position: { before: 'injected-entry' },
  }]);
  await engine.close();
});

// --- (2) Failure and cancellation paths ---------------------------------------------------------

test('Claude run(): a failing turn rejects and reports error then phase', async () => {
  const adapter = new ClaudeAdapter();
  const children: any[] = [];
  const engine = adapter.open(specFor('engine-fail', [], children));
  const run = engine.run({ text: 'hi' } as any, { awaitBackground: 'none' });
  // Kill the process with no result line: handleProcessClose settles the turn as a failure.
  setImmediate(() => children[0].emit('close', 1));

  const events = await drain(run.events);
  await assert.rejects(run.result);
  assert.equal(events.at(-1)?.type, 'phase');
  assert.deepEqual(events.at(-1), {
    type: 'phase', phase: 'done', pendingBackground: 0, undeliveredBackground: 0,
  });
  assert.equal(events.at(-2)?.type, 'error');
  await engine.close();
});

test('Claude run(): cancel() ends the run stream and leaves the session usable', async () => {
  const adapter = new ClaudeAdapter();
  const children: any[] = [];
  const engine = adapter.open(specFor('engine-cancel', [TURN_SCRIPT, TURN_SCRIPT], children));

  const first = engine.run({ text: 'one' } as any, { awaitBackground: 'none' });
  first.cancel();
  // Events already buffered when cancel() lands still drain (RunEventQueue semantics, shared with
  // PI); what cancel() guarantees is that the stream ENDS — no turn events, no terminal phase.
  const cancelled = (await drain(first.events)).map((event) => event.type);
  // Exactly the one event run() pushes synchronously before cancel() lands, and no terminal phase.
  assert.deepEqual(cancelled, ['engine_started']);
  // The turn itself still settles underneath: cancel() ends the run, it does not kill the turn.
  await first.result;
  assert.equal(engine.isAlive(), true, 'cancel() must not tear the session down');

  // The same session serves a second run: one process, two turns.
  const second = engine.run({ text: 'two' } as any, { awaitBackground: 'none' });
  const events = await drain(second.events);
  await second.result;
  assert.equal(children.length, 1, 'the second run must reuse the spawned process');
  assert.equal(events.at(-1)?.type, 'phase');
  assert.ok(
    events.some((event) => event.type === 'tool_use'),
    `the second run replayed the script: ${JSON.stringify(events)}`,
  );
  await engine.close();
});

// --- (3) steer() surfaces acks on the run's stream (D2) -----------------------------------------

test('Claude steer(): a refused injection surfaces injection_rejected on the run stream', async () => {
  const adapter = new ClaudeAdapter();
  const children: any[] = [];
  // No script: the turn stays in flight, so the run's event stream is still open when steer lands.
  const engine = adapter.open(specFor('engine-steer-refused', [[]], children));
  const run = engine.run({ text: 'hi' } as any, { awaitBackground: 'none' });

  // A broken pipe refuses the write, so the engine itself must report the rejection — the ack sink
  // never fires for a message the CLI never received.
  children[0].failWrites = true;
  const steered = engine.steer({ text: 'stop' } as any);
  assert.equal(steered.accepted, false);

  const events = await drain(run.events);
  await run.result.catch(() => undefined);
  const rejected = events.filter((event) => event.type === 'injection_rejected');
  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0], {
    type: 'injection_rejected', injectionId: steered.injectionId, reason: 'refused',
  });
  await engine.close();
});

test('Claude steer(): a delivered injection surfaces injection_delivered with the same id', async () => {
  const adapter = new ClaudeAdapter();
  const children: any[] = [];
  // No auto-script: this test drives the lines itself so the echo lands mid-turn.
  const engine = adapter.open(specFor('engine-steer-delivered', [[]], children));
  const run = engine.run({ text: 'hi' } as any, { awaitBackground: 'none' });

  const steered = engine.steer({ text: 'also do this' } as any);
  assert.equal(steered.accepted, true);
  // `--replay-user-messages` echoes the injected text back: that echo is the delivery ack.
  children[0].emitLines([
    { type: 'user', isReplay: true, uuid: 'u-1', session_id: 'engine-equiv', message: { role: 'user', content: 'also do this' } },
    { type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 0.1, session_id: 'engine-equiv', result: 'ok' },
  ]);

  const events = await drain(run.events);
  await run.result;
  const delivered = events.filter((event) => event.type === 'injection_delivered');
  assert.equal(delivered.length, 1, `expected one injection_delivered, got ${JSON.stringify(events)}`);
  assert.equal((delivered[0] as any).injectionId, steered.injectionId);
  await engine.close();
});

// --- (4) identity string equality tracks spawn compatibility ------------------------------------

const BASE: ClaudeSpawnCompatibility = {
  cwd: '/w', routeIdentity: 'r1', composition: 'direct', interactionBridge: false, teamLead: false,
  teamWorker: false, tools: 'Bash,Read', pluginCapabilityFingerprint: 'fp',
  pluginDirs: ['/a', '/b'], mcpConfigPaths: ['/m1'], mcpToolAllowlist: ['x'],
  supplementalMcpConfigIdentity: 's',
  disableSkills: false, settingSources: null,
};

const VARIANTS: ClaudeSpawnCompatibility[] = [
  BASE,
  { ...BASE },                                             // structurally identical clone
  { ...BASE, cwd: '/w2' },
  { ...BASE, routeIdentity: 'r2' },
  { ...BASE, composition: 'core' as any },
  { ...BASE, interactionBridge: true },
  { ...BASE, teamLead: true },                             // team mode toggles the worker tools
  { ...BASE, teamWorker: true },                           // ...and a worker's mark_routine
  { ...BASE, tools: 'Bash,Reads' },                        // one-character difference
  { ...BASE, tools: null },
  { ...BASE, pluginCapabilityFingerprint: null },
  { ...BASE, pluginDirs: ['/b', '/a'] },                   // order matters
  { ...BASE, pluginDirs: [] },
  { ...BASE, mcpConfigPaths: ['/m1', '/m2'] },
  { ...BASE, mcpToolAllowlist: null },                     // null and [] are NOT the same
  { ...BASE, mcpToolAllowlist: [] },
  { ...BASE, mcpToolAllowlist: ['x', 'y'] },
  { ...BASE, supplementalMcpConfigIdentity: null },
  // The skill surface and the setting sources are fixed at spawn like the MCP set: two agents that
  // differ only here must not share a pooled process, so they must differ in the identity too.
  { ...BASE, disableSkills: true },
  { ...BASE, settingSources: [] },                         // "load none" is not "the CLI default"
  { ...BASE, settingSources: ['project'] },
  { ...BASE, settingSources: ['project', 'user'] },        // order matters
  { ...BASE, settingSources: ['user', 'project'] },
];

test('claudeCompatibilityIdentity is equal for a clone and distinct for every other variant', () => {
  assert.equal(claudeCompatibilityIdentity(VARIANTS[0]), claudeCompatibilityIdentity(VARIANTS[1]));
  const distinct = VARIANTS.slice(1);
  for (let i = 0; i < distinct.length; i += 1) {
    for (let j = i + 1; j < distinct.length; j += 1) {
      assert.notEqual(
        claudeCompatibilityIdentity(distinct[i]), claudeCompatibilityIdentity(distinct[j]),
        `collision:\n  ${JSON.stringify(distinct[i])}\n  ${JSON.stringify(distinct[j])}`,
      );
    }
  }
  assert.notEqual(
    claudeCompatibilityIdentity({ ...BASE, mcpToolAllowlist: null }),
    claudeCompatibilityIdentity({ ...BASE, mcpToolAllowlist: [] }),
  );
  // An agent that switched its skills off, or narrowed its setting sources, has to be re-spawned:
  // both are argv-time flags a live process cannot be re-pointed with.
  assert.notEqual(claudeCompatibilityIdentity(BASE), claudeCompatibilityIdentity({ ...BASE, disableSkills: true }));
  assert.notEqual(claudeCompatibilityIdentity(BASE), claudeCompatibilityIdentity({ ...BASE, settingSources: [] }));
});

// --- (5) Provider rate-limit signals (P2.5b) ----------------------------------------------------

test('Claude forwards rate_limit_event to the injected reporter, with no turn in flight', async () => {
  const seen: Array<{ info: unknown; origin: unknown }> = [];
  const adapter = new ClaudeAdapter({
    onRateLimit: async (info, origin) => { seen.push({ info, origin }); },
  });
  const children: any[] = [];
  const spec = specFor('engine-ratelimit', [], children);
  spec.route.connection = 'max20';
  const engine = adapter.open(spec);

  const info = { rateLimitType: 'five_hour', utilization: 0.93, resetsAt: 1786160107 };
  // Staged directly on stdout with no prompt written: this is the case the plan's "emit a
  // rate_limit event" instruction would have dropped, because there is no turn to carry it.
  children[0].emitLines([{ type: 'rate_limit_event', rate_limit_info: info }]);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(seen, [{
    info,
    // `mode` is the connection the route was resolved for.
    origin: { provider: 'anthropic', displayName: 'Anthropic', mode: 'max20' },
  }]);
  await engine.close();
});


const cacheAccounting = {
  usageReported: true, inputTokens: 2, outputTokens: 4, cacheReadTokens: 165000,
  cacheCreationTokens: 1017, promptTokens: 166019, cachedTokens: 165000, model: 'claude-x',
};

function cacheEngineFixture(accounting = false) {
  let sink!: BackgroundTurnSink;
  const selection = { backend: 'claude' as const, provider: null, connection: 'work', model: 'claude-x', thinking: null };
  const result = { sessionId: 'cached', rateLimited: false,
    reportedAccounting: accounting ? cacheAccounting : undefined } as AgentResult;
  const host: ClaudeEngineSessionHost = {
    sessionId: 'cached', lastTokenUsage: null, lastModelName: null, modelName: 'claude-x',
    sendMessage: async () => result, injectUserMessage: () => false, setInjectionAckSink: () => {},
    setBackgroundTurnSink: (next) => { sink = next; },
    compact: async () => { throw new Error('not used'); }, close: () => {}, kill: () => false, isAlive: () => true,
  };
  const spec = engineSpecFixture({ sessionId: 'cached', model: 'claude-x', connection: 'work', cortexContext: { selection } });
  const engine = new ClaudeEngineSession(host, spec, 'fixture');
  return { engine, result, selection, sink: () => sink };
}

test('Claude foreground records actual cache identity only after observed provider usage', async () => {
  const { engine, selection } = cacheEngineFixture(true);
  const run = engine.run({ text: 'work' }, { awaitBackground: 'none' });
  await run.result;
  assert.deepEqual(cacheSession('cached')?.selection, selection);
  await engine.close();
});

test('Claude background success seeds cache identity without adopting a subagent model', async () => {
  const fixture = cacheEngineFixture();
  await fixture.engine.run({ text: 'work' }, { awaitBackground: 'none' }).result;
  assert.equal(cacheSession('cached'), null);
  fixture.sink().onAssistantText('done', 'claude-x');
  fixture.sink().onAssistantText('nested result', 'claude-other', { toolUseId: 'nested' } as any);
  fixture.sink().onResult({ ...fixture.result, reportedAccounting: cacheAccounting });
  assert.deepEqual(cacheSession('cached')?.selection, fixture.selection);
  await fixture.engine.close();
});

// --- Quota stop: a turn the quota-stop hook ended reports as rate-limited ----------------------

const HOOK_STOPPED_SCRIPT = [
  { type: 'assistant', message: { model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a' }] } },
  {
    type: 'result', subtype: 'success', is_error: false, terminal_reason: 'hook_stopped', stop_reason: 'tool_use',
    num_turns: 2, total_cost_usd: 0.01, session_id: 'engine-equiv', result: '',
  },
];

for (const [route, expected] of [['max20', true], ['other', false]] as const) {
  test(`Claude hook-stopped turn on a ${expected ? 'stopped' : 'free'} route: rateLimited=${expected}`, async () => {
    const adapter = new ClaudeAdapter({ quotaStopMessage: (name) => (name === 'max20' ? 'quota stop' : null) });
    const spec = specFor(`engine-quota-stop-${route}`, [HOOK_STOPPED_SCRIPT]);
    spec.route.connection = route;
    const engine = adapter.open(spec);
    const result = await engine.run({ text: 'go' } as any, { awaitBackground: 'none' }).result;
    assert.equal(result.rateLimited, expected);
    assert.equal(result.rateLimitMessage, expected ? 'quota stop' : null);
    await engine.close();
  });
}

test('Claude background continuation stopped by the quota hook reaches the sink as rate-limited', async () => {
  let sink!: BackgroundTurnSink;
  const host: ClaudeEngineSessionHost = {
    sessionId: 'bg-stop', lastTokenUsage: null, lastModelName: null, modelName: 'claude-x',
    sendMessage: async () => ({ sessionId: 'bg-stop', rateLimited: false, pendingBackgroundTasks: 1 } as AgentResult),
    injectUserMessage: () => false, setInjectionAckSink: () => {}, setBackgroundTurnSink: (next) => { sink = next; },
    compact: async () => { throw new Error('not used'); }, close: () => {}, kill: () => false, isAlive: () => true,
  };
  const spec = engineSpecFixture({ sessionId: 'bg-stop', model: 'claude-x', connection: 'work' });
  const engine = new ClaudeEngineSession(host, spec, 'fixture', () => 'quota stop');
  const run = engine.run({ text: 'work' }, { awaitBackground: 'hold' } as any);
  await run.result;
  sink.onResult({ sessionId: 'bg-stop', rateLimited: false, hookStopped: true, rateLimitMessage: null } as AgentResult);
  const settled = await run.settled;
  assert.equal(settled.rateLimited, true);
  assert.equal(settled.rateLimitMessage, 'quota stop');
  await engine.close();
});
