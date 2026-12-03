import { engineSpecFixture } from '../engine-spec-fixture.js';


import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createQuotaProbe } from '../../src/agent-adapter/pi/quota-probe.js';
import type { NormalizedEvent } from '../../src/agent-adapter/normalize/event-types.js';
import type { CodexQuotaReading } from '@core/codex-quota.js';
import { reportCodexQuota, resolveQuotaSource } from '../../src/agent-adapter/pi/quota-sink.js';
import { PIAdapter } from '../../src/agent-adapter/pi/adapter.js';
import { piPool } from './pi-pool-fixture.js';
import {
  initRateLimitThrottle, getThrottleState, handleRateLimitEvent, _testReset,
  type RateLimitThrottleState,
} from '../../src/domain/costs/rate-limit-throttle.js';
import { MockAdapter } from '../../src/platform/testing.js';
import { ProviderStateRepo } from '../../src/store/provider-state-repo.js';
import { UsageStore } from '../../src/domain/costs/usage-store.js';
import { makeFakeRuntimeFactory } from './pi-fake-runtime.js';

const CODEX_HEADERS: Record<string, string> = {
  'x-codex-plan-type': 'pro',
  'x-codex-primary-used-percent': '93',
  'x-codex-primary-window-minutes': '10080',
  'x-codex-primary-reset-at': '1786160107',
};

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The probe installed on a stub extension host, with the readings it reported. */
function installProbe(report?: (reading: CodexQuotaReading) => void) {
  const handlers = new Map<string, Handler>();
  const sent: CodexQuotaReading[] = [];
  const api = { on: (event: string, handler: Handler) => handlers.set(event, handler), registerTool() {} };
  createQuotaProbe(report ?? ((reading) => { sent.push(reading); }))(api as never);
  return {
    sent,
    fire(event: string, payload: unknown) {
      const handler = handlers.get(event);
      assert.ok(handler, `no handler registered for ${event}`);
      return handler(payload, {});
    },
    registered: () => [...handlers.keys()],
  };
}

test('reports the quota it read off a codex response', () => {
  const probe = installProbe();
  assert.deepEqual(probe.registered(), ['after_provider_response']);

  probe.fire('after_provider_response', { status: 200, headers: CODEX_HEADERS });

  assert.deepEqual(probe.sent, [{
    provider: 'openai-codex',
    planType: 'pro',
    windows: [{ type: 'codex_primary', utilization: 0.93, resetsAt: 1786160107 }],
    status: 200,
  }]);
});

test('reports quota from a failed response too, since the headers still carry it', () => {
  const probe = installProbe();
  probe.fire('after_provider_response', { status: 429, headers: CODEX_HEADERS });
  assert.equal(probe.sent.length, 1);
  assert.equal(probe.sent[0].status, 429);
});

test('a refused request marks only the spent windows rejected; a 200 at 100% or a plain 429 does not', async () => {
  const submitted = async (reading: CodexQuotaReading) => {
    const calls: Array<{ type: string; status?: string }> = [];
    await reportCodexQuota(reading, { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'work' }, {
      submit: async (info) => { calls.push({ type: info.rateLimitType, ...(info.status ? { status: info.status } : {}) }); },
      usageStore: { update: async () => {} },
    });
    return calls;
  };
  const windows = [
    { type: 'codex_primary', utilization: 1, resetsAt: 1786160107 },
    { type: 'codex_secondary', utilization: 0.4, resetsAt: 1786700000 },
  ];
  assert.deepEqual(await submitted({ provider: 'openai-codex', planType: 'plus', windows, status: 429 }),
    [{ type: 'codex_primary', status: 'rejected' }, { type: 'codex_secondary' }]);
  assert.deepEqual(await submitted({ provider: 'openai-codex', planType: 'plus', windows, status: 200 }),
    [{ type: 'codex_primary' }, { type: 'codex_secondary' }]);
  assert.deepEqual(await submitted({ provider: 'openai-codex', planType: 'plus', status: 429,
    windows: [{ type: 'codex_primary', utilization: 0.3, resetsAt: 1786160107 }] }), [{ type: 'codex_primary' }]);
});

test('stays silent for a provider that advertises no quota', () => {
  const probe = installProbe();
  probe.fire('after_provider_response', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  assert.deepEqual(probe.sent, []);
});

test('never lets a reporting failure escape into the turn', () => {
  const probe = installProbe(() => { throw new Error('store closed'); });
  probe.fire('after_provider_response', { status: 200, headers: CODEX_HEADERS });
});

test('ignores an event whose headers are missing or malformed', () => {
  const probe = installProbe();
  probe.fire('after_provider_response', { status: 200 });
  probe.fire('after_provider_response', { status: 200, headers: 'nope' });
  assert.deepEqual(probe.sent, []);
});

// --- server side: the reading reaches the throttle under the keys dispatch gates on ---

const READING = {
  provider: 'openai-codex' as const,
  planType: 'pro',
  windows: [
    { type: 'codex_primary', utilization: 0.96, resetsAt: 1786160107 },
    { type: 'codex_secondary', utilization: 0.91, resetsAt: 1785823070 },
  ],
};

test('submits one throttle event per window, keeping utilization, label, and reset intact', async () => {
  const calls: unknown[] = [];
  const records: unknown[] = [];
  await reportCodexQuota(
    {
      ...READING,
      windows: [
        { type: 'codex_primary', utilization: 0.96, resetsAt: 1786160107 },
        { type: 'model_scoped', label: 'GPT-5', utilization: 0.91, resetsAt: 1785823070 },
      ],
    },
    { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
    {
      submit: async (info, source) => { calls.push({ info, source }); },
      usageStore: { update: async (record) => { records.push(record); } },
      now: () => 1_786_000_000_000,
    },
  );

  assert.deepEqual(calls, [
    {
      info: { rateLimitType: 'codex_primary', utilization: 0.96, resetsAt: 1786160107 },
      source: { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
    },
    {
      info: { rateLimitType: 'model_scoped', rateLimitLabel: 'GPT-5', utilization: 0.91, resetsAt: 1785823070 },
      source: { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
    },
  ]);
  assert.equal((records as any[])[0].windows[1].label, 'GPT-5');
});

test('a usage persistence failure does not suppress existing throttle submissions', async () => {
  const calls: unknown[] = [];

  await assert.rejects(
    reportCodexQuota(
      READING,
      { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
      {
        submit: async (info, source) => { calls.push({ info, source }); },
        usageStore: { update: async () => { throw new Error('usage store unavailable'); } },
      },
    ),
    /usage store unavailable/,
  );

  assert.deepEqual(calls, READING.windows.map((window) => ({
    info: {
      rateLimitType: window.type,
      utilization: window.utilization,
      resetsAt: window.resetsAt,
    },
    source: { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
  })));
});

test('a throttle failure does not suppress usage persistence', async () => {
  const records: unknown[] = [];

  await assert.rejects(
    reportCodexQuota(
      READING,
      { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
      {
        submit: async () => { throw new Error('throttle unavailable'); },
        usageStore: { update: async (record) => { records.push(record); } },
      },
    ),
    /throttle unavailable/,
  );

  assert.equal(records.length, 1);
});

test('persists usage under source provider and displayName even when the reading provider differs', async () => {
  const records: any[] = [];
  await reportCodexQuota(
    { ...READING, provider: 'openai-codex' },
    { provider: 'my-codex', displayName: 'My Codex', mode: 'my-codex' },
    {
      submit: async () => {},
      usageStore: { update: async (record) => { records.push(record); } },
      now: () => 1_786_000_000_999,
    },
  );

  assert.deepEqual(records, [{
    provider: 'my-codex',
    displayName: 'My Codex',
    modes: ['my-codex'],
    windows: READING.windows,
    observedAt: 1_786_000_000,
    freshness: 'stale',
    billing: 'subscription',
  }]);
});

test('an account\'s reading lands on the account\'s own row and throttle route', async () => {
  const records: any[] = [];
  const submitted: any[] = [];
  const source = resolveQuotaSource({ provider: 'openai-codex', connection: 'codex-lab' });
  await reportCodexQuota(READING, source, {
    submit: async (_info, from) => { submitted.push(from); },
    usageStore: { update: async (record) => { records.push(record); } },
    now: () => 1_786_000_000_999,
  });
  assert.equal(records[0].route, 'codex-lab');
  assert.deepEqual(records[0].modes, ['codex-lab']);
  assert.ok(submitted.every((from) => from.provider === 'openai-codex' && from.mode === 'codex-lab'));
  const own = resolveQuotaSource({ provider: 'openai-codex', connection: undefined });
  assert.equal(own.mode, 'openai-codex');
});

test('persists every below-threshold window across restart with its observation time', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-codex-usage-'));
  const filePath = path.join(dir, 'provider-state.json');
  const persistence = (repo: ProviderStateRepo) => ({
    load: () => repo.getProviderUsage(),
    save: (records: Parameters<ProviderStateRepo['setProviderUsage']>[0]) => repo.setProviderUsage(records),
  });
  const reading = {
    ...READING,
    windows: [
      { type: 'codex_primary', utilization: 0.12, resetsAt: 1_786_160_107 },
      { type: 'codex_secondary', utilization: 0.34, resetsAt: 1_785_823_070 },
    ],
  };
  const calls: unknown[] = [];

  try {
    const first = new UsageStore(persistence(new ProviderStateRepo(filePath)));
    await reportCodexQuota(
      reading,
      { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
      {
        submit: async (info, source) => { calls.push({ info, source }); },
        usageStore: first,
        now: () => 1_786_000_000_999,
      },
    );
    const restarted = new UsageStore(persistence(new ProviderStateRepo(filePath)));

    assert.deepEqual(await restarted.get('openai-codex'), {
      provider: 'openai-codex',
      displayName: 'OpenAI Codex',
      modes: ['openai-codex'],
      windows: reading.windows,
      observedAt: 1_786_000_000,
      freshness: 'stale',
      billing: 'subscription',
    });
    assert.deepEqual(calls, reading.windows.map((window) => ({
      info: {
        rateLimitType: window.type,
        utilization: window.utilization,
        resetsAt: window.resetsAt,
      },
      source: { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
    })));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function waitForThrottle(attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    if (getThrottleState().providers.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Poll until the raw protocol tap has delivered what the assertion needs. */
async function waitFor(condition: () => boolean, label: string, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('a quota reading from the PI session throttles the provider it was routed under', async (t) => {
  t.onTestFinished(() => _testReset());
  let saved: RateLimitThrottleState | null = null;
  await initRateLimitThrottle(
    new MockAdapter({ adminChannel: 'mock-admin' }) as never,
    { save: async (state) => { saved = state; }, load: async () => saved },
  );

  const fake = makeFakeRuntimeFactory();
  // The throttle and the usage cache are injected, not defaulted (D10/P2.5b): this is the wiring
  // `domain/runs/adapters.ts` performs for the daemon, and an adapter built without it reports
  // nothing rather than writing the real singletons.
  const persisted: unknown[] = [];
  const adapter = new PIAdapter(fake.factory, undefined, {
    usageStore: { get: async () => null, update: async (record) => { persisted.push(record); } },
    submitRateLimit: handleRateLimitEvent,
  });
  const engine = piPool(adapter).open(engineSpecFixture({
    sessionId: null,
    sessionKey: 'quota-wire',
    resume: false,
    piProvider: 'openai-codex',
  }));
  assert.equal(fake.requests[0].reportsProviderQuota, true, 'every PI run installs the probe');
  // The reading is a raw protocol event that the run's translated stream cannot reconstruct
  // (`session_started` has no RunEvent equivalent), so tap the engine's NormalizedEvent port.
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'opening' }, {
    awaitBackground: 'none', onNormalizedEvent: (event) => raw.push(event),
  });
  void run.result.catch(() => undefined);

  const reading: CodexQuotaReading = {
    provider: 'openai-codex',
    planType: 'pro',
    windows: [{ type: 'codex_primary', utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 }],
  };
  const runtime = await fake.runtime();
  runtime.emitQuota(reading);

  await waitForThrottle();
  await waitFor(() => raw.length >= 2, 'session_started and rate_limit');
  assert.equal(raw[0]?.type, 'session_started');
  assert.deepEqual(raw[1], { type: 'rate_limit', raw: reading });
  engine.kill();
  const state = getThrottleState();
  assert.deepEqual(state.providers.map((p) => p.provider), ['openai-codex']);
  assert.deepEqual(state.providers[0].modes, ['openai-codex']);
  assert.deepEqual(state.providers[0].windows.map((w) => w.type), ['codex_primary']);
  assert.equal(persisted.length, 1, 'the same reading also lands in the injected usage cache');
});

test('an unwired PI adapter surfaces the reading but never reaches the daemon throttle', async (t) => {
  t.onTestFinished(() => _testReset());
  let saved: RateLimitThrottleState | null = null;
  await initRateLimitThrottle(
    new MockAdapter({ adminChannel: 'mock-admin' }) as never,
    { save: async (state) => { saved = state; }, load: async () => saved },
  );

  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory);
  const engine = piPool(adapter).open(engineSpecFixture({
    sessionId: null,
    sessionKey: 'quota-unwired',
    resume: false,
    piProvider: 'openai-codex',
  }));
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'opening' }, {
    awaitBackground: 'none', onNormalizedEvent: (event) => raw.push(event),
  });
  void run.result.catch(() => undefined);
  const reading: CodexQuotaReading = {
    provider: 'openai-codex',
    planType: 'pro',
    windows: [{ type: 'codex_primary', utilization: 0.96, resetsAt: Math.floor(Date.now() / 1000) + 3600 }],
  };
  const runtime = await fake.runtime();
  runtime.emitQuota(reading);

  // The transcript-facing half is unchanged — the reading still becomes a normalized event.
  await waitFor(() => raw.length >= 2, 'session_started and rate_limit');
  assert.equal(raw[0]?.type, 'session_started');
  assert.deepEqual(raw[1], { type: 'rate_limit', raw: reading });
  // What changed (D10/P2.5b): with no injected sink the reading activates no throttle. Before this
  // slice the sink defaulted to the daemon's `handleRateLimitEvent` and a bare adapter — a trial,
  // a test — wrote the real one.
  await waitForThrottle(10);
  assert.deepEqual(getThrottleState().providers, []);
  engine.kill();
});

test('resolves the provider and mode that the dispatch gate looks up', () => {
  // A PI selection names no connection: its provider is its connection, as routeName() files it.
  assert.deepEqual(
    resolveQuotaSource({ provider: 'openai-codex' }),
    { provider: 'openai-codex', displayName: 'OpenAI Codex', mode: 'openai-codex' },
  );
  // A spec route that does carry a connection is filed under it.
  assert.equal(resolveQuotaSource({ provider: 'openai-codex', connection: 'sol-overflow' }).mode, 'sol-overflow');
  // No provider on the profile → resolveRateLimitProvider falls back to the backend name.
  assert.deepEqual(resolveQuotaSource({}), { provider: 'pi', displayName: 'pi', mode: 'pi' });
});
