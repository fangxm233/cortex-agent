// The quota stop on the PI backend: the extension aborts at a tool boundary, and the session reports
// the stopped turn as rate-limited so it lands in the resume queue like a Claude turn the hook ended.
import { engineSpecFixture } from '../engine-spec-fixture.js';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createQuotaStop } from '../../src/agent-adapter/pi/quota-stop.js';
import { createCortexExtensions } from '../../src/agent-adapter/pi/extensions.js';
import { PIAdapter, type PIAdapterHooks, type QuotaStopLookup } from '../../src/agent-adapter/pi/adapter.js';
import type { PiSessionRequest } from '../../src/agent-adapter/pi/session-options.js';
import { piPool } from './pi-pool-fixture.js';
import { makeFakeRuntimeFactory, type FakeRuntime } from './pi-fake-runtime.js';

type Handler = (event: unknown, ctx: unknown) => unknown;

function installStop(check: () => string | null) {
  const handlers = new Map<string, Handler>();
  const stopped: string[] = [];
  let aborts = 0;
  createQuotaStop(check, (reason) => stopped.push(reason))({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as never);
  const turnEnd = (toolResults: unknown[]) => handlers.get('turn_end')!({ type: 'turn_end', toolResults }, { abort: () => { aborts += 1; } });
  return { stopped, turnEnd, aborts: () => aborts, registered: [...handlers.keys()] };
}

test('the stop aborts at a turn boundary that has tool results to send on', () => {
  const stop = installStop(() => 'Quota stop: the openai-codex five-hour window is at 97%');
  assert.deepEqual(stop.registered, ['turn_end']);
  stop.turnEnd([{ role: 'toolResult' }]);
  assert.equal(stop.aborts(), 1);
  assert.deepEqual(stop.stopped, ['Quota stop: the openai-codex five-hour window is at 97%']);
});

test('a turn without tool results, or with no stop in force, runs on', () => {
  const quiet = installStop(() => null);
  quiet.turnEnd([{ role: 'toolResult' }]);
  const final = installStop(() => 'stop');
  final.turnEnd([]);
  const broken = installStop(() => { throw new Error('lookup failed'); });
  broken.turnEnd([{ role: 'toolResult' }]);
  assert.equal(quiet.aborts() + final.aborts() + broken.aborts(), 0);
});

test('the session installs the stop only when the host can stop it', () => {
  const request = { env: {}, disableHooks: true, pluginMcpServers: [] } as unknown as PiSessionRequest;
  const names = (hooks: Parameters<typeof createCortexExtensions>[1]) => createCortexExtensions(request, hooks).map((item) => item.name);
  assert.ok(!names({}).includes('cortex-quota-stop'));
  assert.ok(names({ quotaStop: () => null }).includes('cortex-quota-stop'));
});

function codexSpec(connection: string | null) {
  const spec = engineSpecFixture({ sessionId: null, sessionKey: `stop-${connection ?? 'default'}`, resume: false });
  return { ...spec, model: { ...spec.model, provider: 'openai-codex' }, route: { ...spec.route, connection } };
}

async function openRun(lookup: QuotaStopLookup, connection: string | null = null, hooks: PIAdapterHooks = {}) {
  const fake = makeFakeRuntimeFactory({ sessionId: 'pi-backend' });
  const adapter = new PIAdapter(fake.factory, undefined, { quotaStop: lookup, ...hooks });
  const engine = piPool(adapter).open(codexSpec(connection) as never);
  const run = engine.run({ text: 'work' }, { awaitBackground: 'none' });
  const runtime: FakeRuntime = await fake.runtime();
  for (let i = 0; i < 20 && runtime.prompts().length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  return { engine, run, runtime };
}

test('a quota-stopped PI turn resolves rate-limited with the stop reason', async () => {
  const asked: unknown[] = [];
  const { engine, run, runtime } = await openRun((provider, route, keys) => {
    asked.push([provider, route, keys]);
    return 'Quota stop: the work five-hour window is at 97%';
  }, 'work');
  const reason = runtime.callbacks.quotaStop?.();
  assert.equal(reason, 'Quota stop: the work five-hour window is at 97%');
  runtime.callbacks.onQuotaStop?.(reason!);
  runtime.emitAgentStart();
  runtime.emitAgentEnd({ stopReason: 'aborted' });
  const result = await run.result;
  assert.equal(result.rateLimited, true);
  assert.equal(result.rateLimitMessage, 'Quota stop: the work five-hour window is at 97%');
  const [provider, route, keys] = asked[0] as [string, string, unknown[]];
  assert.deepEqual([provider, route], ['openai-codex', 'work']);
  assert.ok(keys.includes('pi-backend'));
  engine.kill();
});

test('the default Codex login is looked up under the provider name; an unstopped turn completes', async () => {
  const routes: string[] = [];
  const { engine, run, runtime } = await openRun((_provider, route) => { routes.push(route); return null; });
  assert.equal(runtime.callbacks.quotaStop?.(), null);
  runtime.emitSimpleTurn('done');
  const result = await run.result;
  assert.equal(result.rateLimited, false);
  assert.deepEqual(routes, ['openai-codex']);
  engine.kill();
});

test('without a lookup the runtime gets no stop callbacks', async () => {
  const fake = makeFakeRuntimeFactory({ sessionId: 'no-stop' });
  const engine = piPool(new PIAdapter(fake.factory)).open(codexSpec(null) as never);
  const run = engine.run({ text: 'work' }, { awaitBackground: 'none' });
  const runtime = await fake.runtime();
  assert.equal(runtime.callbacks.quotaStop, undefined);
  run.cancel();
  engine.kill();
});

const USAGE_LIMIT = 'You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.';

async function failWith(message: string, limited: boolean) {
  const asked: string[] = [];
  const { engine, run, runtime } = await openRun(() => null, 'work', {
    quotaLimited: (provider, route) => { asked.push(`${provider}::${route}`); return limited; },
  });
  runtime.emitAgentStart();
  runtime.emitAgentEnd({ provider: 'openai-codex', stopReason: 'error', errorMessage: message });
  const outcome = await run.result.then((result) => ({ result, error: null }), (error: Error & { reason?: string }) => ({ result: null, error }));
  engine.kill();
  return { ...outcome, asked };
}

test('a usage-limit refusal on a held account resolves rate-limited, so the turn resumes', async () => {
  const { result, asked } = await failWith(USAGE_LIMIT, true);
  assert.equal(result?.rateLimited, true);
  assert.equal(result?.rateLimitMessage, USAGE_LIMIT);
  assert.deepEqual(asked, ['openai-codex::work']);
});

test('a usage-limit refusal without quota evidence stays a provider error', async () => {
  const { error } = await failWith(USAGE_LIMIT, false);
  assert.equal(error?.reason, 'provider_error');
});

test('other provider errors stay provider errors even while the account is held', async () => {
  const { error, asked } = await failWith('Connection error.', true);
  assert.equal(error?.reason, 'provider_error');
  assert.deepEqual(asked, []);
});
