import { engineSpecFixture } from '../engine-spec-fixture.js';

import { test } from 'vitest';
import assert from 'node:assert/strict';

import { PIAdapter } from '../../src/agent-adapter/pi/adapter.js';
import { toRunEvent, type RunEvent } from '../../src/agent-adapter/run-events.js';
import type { EngineSpec } from '../../src/agent-adapter/types.js';
import type { AgentResult } from '../../src/core/types/agent-types.js';
import type { NormalizedEvent } from '../../src/agent-adapter/normalize/event-types.js';
import { collectEvents, makeFakeRuntimeFactory } from './pi-fake-runtime.js';

function spec(sessionKey: string): EngineSpec {
  return engineSpecFixture({ sessionId: null, sessionKey, resume: false, piProvider: 'fake' });
}

async function receiptCheckpoint(events: RunEvent[], expected: RunEvent[]) {
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events.filter((event) => event.type === 'input_consumed'), expected);
}

test.each([null, 'previous-entry'])('PI receipts follow opening acceptance once, after %s', async (leafId) => {
  const fake = makeFakeRuntimeFactory();
  const engine = new PIAdapter(fake.factory).open(spec('opening-receipt'));
  const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  const events: RunEvent[] = [];
  const drained = (async () => { for await (const event of run.events) events.push(event); })();
  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  await receiptCheckpoint(events, []);
  runtime.leafId = leafId;
  runtime.emit({ type: 'agent_start' });
  await receiptCheckpoint(events, []);
  runtime.emitUserMessage('opening');
  runtime.emitUserMessage('opening');
  const expected: RunEvent[] = [{ type: 'input_consumed', backendSessionId: 'fake-opening-receipt',
    ...(leafId ? { position: { after: leafId } } : {}) }];
  await receiptCheckpoint(events, expected);
  const injected = engine.steer({ text: 'follow up' }, 'receipt-injection');
  assert.equal(injected.accepted, true);
  runtime.leafId = 'opening-entry';
  runtime.emitUserMessage('follow up');
  runtime.emitAgentEnd();
  await run.result;
  await drained;
  await receiptCheckpoint(events, expected);
  assertInjectionReceipt(events);
  await engine.close();
});

function assertInjectionReceipt(events: RunEvent[]) {
  assert.deepEqual(events.filter((event) => event.type === 'injection_delivered'), [{
    type: 'injection_delivered', injectionId: 'receipt-injection', foldedIntoTurn: true,
    position: { after: 'opening-entry' },
  }]);
}

test('PI history observed during runtime creation is not opening acceptance', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(async (request, callbacks, services) => {
    callbacks.onEvent({ type: 'message_start', message: { role: 'user', content: [] } });
    return fake.factory(request, callbacks, services);
  });
  const engine = adapter.open(spec('receipt-history'));
  t.onTestFinished(() => engine.close());
  const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  runtime.emitAgentStart();
  runtime.emitAgentEnd();
  await run.result;
  const receipts = (await collectEvents(run.events)).filter((event) => event.type === 'input_consumed');
  assert.deepEqual(receipts, [{ type: 'input_consumed', backendSessionId: 'fake-receipt-history' }]);
});

test('PI preflight rejection has no receipt; each later run gets its own receipt', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const engine = new PIAdapter(async (request, callbacks, services) => {
    const handle = await fake.factory(request, callbacks, services);
    fake.runtimes[0].promptRejections.push(new Error('preflight refused'));
    return handle;
  }).open(spec('receipt-retry'));
  t.onTestFinished(() => engine.close());
  const failed = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  await assert.rejects(failed.result, /preflight refused/);
  const failedEvents = await collectEvents(failed.events);
  assert.equal(failedEvents.some((event) => event.type === 'input_consumed'), false);
  const runtime = await fake.runtime(0);
  for (let index = 0; index < 2; index++) {
    const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
    await runtime.nextCall('prompt');
    runtime.emitAgentStart();
    runtime.emitUserMessage('opening');
    runtime.emitAgentEnd();
    await run.result;
    const receipts = (await collectEvents(run.events)).filter((event) => event.type === 'input_consumed');
    assert.deepEqual(receipts, [{ type: 'input_consumed', backendSessionId: 'fake-receipt-retry' }]);
  }
});

/** The trailing phase the engine appends once a PI turn's stream has ended. */
const DONE: RunEvent = {
  type: 'phase', phase: 'done', pendingBackground: 0, undeliveredBackground: 0,
};

test('open().run() yields the phased events, in order, for a scripted PI turn', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory);
  const engine = adapter.open(spec('pi-engine-parity'));
  t.onTestFinished(() => engine.close());

  // The raw protocol record the engine forwards is the authority for the phased stream; it is
  // tapped from the same run so the RunEvent stream can be asserted against the wire, not
  // against a second (deleted) surface.
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'opening' }, {
    awaitBackground: 'none',
    onNormalizedEvent: (event) => raw.push(event),
  });
  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  runtime.emitSimpleTurn('hello', { usage: { cost: { total: 0.02 } } });
  const result = await run.result;
  const settled = await run.settled;
  const events = await collectEvents(run.events);

  // Literal PI protocol facts (legacy spawn() parity expectations folded in): one turn, in order,
  // including the terminal marker the engine drops.
  assert.deepEqual(raw, [
    { type: 'session_started', sessionId: 'fake-pi-engine-parity', sessionFile: runtime.sessionFile },
    // The session's default `streamDeltas` keeps the per-token preview event AND the whole
    // buffered message; both are part of the real wire record the tap forwards.
    { type: 'assistant_delta', text: 'hello', blockId: 'msg-1' },
    { type: 'assistant_text', text: 'hello', blockId: 'msg-1' },
    { type: 'turn_progress', numTurns: 1 },
    {
      type: 'cost_record', provider: 'fake', model: 'fake-model',
      tokens_in: 0, tokens_out: 0,
      prompt_tokens: null, cached_tokens: null,
      input_tokens: null, output_tokens: null,
      cache_read_tokens: null, cache_creation_tokens: null,
      provider_requests: 1, cost_usd: 0.02,
    },
    { type: 'turn_complete', numTurns: 1, totalCostUsd: 0.02 },
  ]);

  const expectedResult: AgentResult = {
    sessionId: 'fake-pi-engine-parity',
    total_cost_usd: 0.02,
    num_turns: 1,
    rateLimited: false,
    rateLimitMessage: null,
    planFilePath: null,
    enteredPlanMode: false,
    exitedPlanMode: false,
    // PI's `buildAgentResult` always writes the key (undefined when the turn asked nothing), and
    // the strict comparison pins that own property rather than treating an absent key as equal.
    askUserQuestions: undefined,
    finalOutput: 'hello',
  };
  // The RunEvent stream is the tapped protocol record phased foreground, minus `turn_complete`
  // (the marker, not a result), plus the input receipt, authoritative result and terminal phase.
  const expected: RunEvent[] = [
    toRunEvent(raw[0], 'foreground'),
    { type: 'input_consumed', backendSessionId: 'fake-pi-engine-parity' },
    ...raw.slice(1)
      .filter((event) => event.type !== 'turn_complete')
      .map((event) => toRunEvent(event, 'foreground')),
    { type: 'foreground_result', result: expectedResult },
    DONE,
  ];
  assert.deepEqual(events, expected);
  assert.deepEqual(result, expectedResult);
  assert.deepEqual(settled, expectedResult);
});

test('open().run() rejects a failed PI turn with the provider error', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory);
  const engine = adapter.open(spec('pi-engine-fail'));
  t.onTestFinished(() => engine.close());

  const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  runtime.emitAgentStart();
  runtime.emitAgentEnd({ stopReason: 'error', errorMessage: 'boom' });

  const engineError = await run.result.then(
    () => assert.fail('engine run must reject'),
    (error: Error) => error,
  );
  // Literal expectations, folded in from the deleted spawn().send() comparison.
  assert.equal(engineError.message, 'boom');
  assert.equal((engineError as Error & { reason?: string }).reason, 'provider_error');

  // A rejected turn ends the run stream with its terminal phase and no foreground result.
  const events = await collectEvents(run.events);
  assert.deepEqual(events.map((event) => event.type), ['engine_started', 'input_consumed', 'cost_record', 'phase']);
  assert.deepEqual(events.at(-1), DONE);
});

test('open().run() surfaces steer refusals and deliveries on the run stream', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory);
  const engine = adapter.open(spec('pi-engine-steer'));
  t.onTestFinished(() => engine.close());

  const run = engine.run({ text: 'opening' }, { awaitBackground: 'none' });
  // The prompt has not reached PI (the runtime may not even exist yet): PI refuses by design.
  const refused = engine.steer({ text: 'too early' });
  assert.equal(refused.accepted, false);

  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  const accepted = engine.steer({ text: 'while running' });
  assert.equal(accepted.accepted, true);

  runtime.emitAgentStart();
  runtime.emitUserMessage('while running');
  runtime.emitAssistantText('reply');
  runtime.emitAgentEnd({ usage: { cost: { total: 0.01 } } });

  await run.result;
  const events = await collectEvents(run.events);
  const injections = events.filter(
    (event) => event.type === 'injection_delivered' || event.type === 'injection_rejected',
  );
  assert.deepEqual(injections, [
    { type: 'injection_rejected', injectionId: refused.injectionId, reason: 'refused' },
    { type: 'injection_delivered', injectionId: accepted.injectionId, foldedIntoTurn: true },
  ]);
  assert.equal(events.at(-1)?.type, 'phase');
});

test('cancel() ends the run stream without closing the session; a later run still works', async (t) => {
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory);
  const engine = adapter.open(spec('pi-engine-cancel'));
  t.onTestFinished(() => engine.close());

  const first = engine.run({ text: 'first' }, { awaitBackground: 'none' });
  void first.result.catch(() => undefined);
  const runtime = await fake.runtime(0);
  await runtime.nextCall('prompt');
  runtime.emitAgentStart();

  first.cancel();
  const firstEvents = await collectEvents(first.events);
  assert.deepEqual(firstEvents.at(-1), DONE);
  assert.equal(runtime.disposed, false, 'cancel must not dispose the session');

  const second = engine.run({ text: 'second' }, { awaitBackground: 'none' });
  await runtime.nextCall('prompt');
  runtime.emitAgentStart();
  runtime.emitAssistantText('second reply');
  runtime.emitAgentEnd({ usage: { cost: { total: 0.03 } } });
  const result = await second.result;
  const secondEvents = await collectEvents(second.events);

  assert.deepEqual(secondEvents.at(-1), DONE);
  assert.equal(result.total_cost_usd, 0.03);
  assert.equal(runtime.disposed, false);
});
