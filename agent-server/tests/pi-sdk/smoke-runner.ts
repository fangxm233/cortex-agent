import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadPiDefaultModels, loadPiSdk } from '../../src/core/pi-sdk.js';
import type { CodexQuotaReading } from '../../src/core/codex-quota.js';
import { reportCodexQuota, resolveQuotaSource } from '../../src/agent-adapter/pi/quota-sink.js';
import {
  createPiRuntime, type PiRuntimeHandle, type PiRawEvent,
} from '../../src/agent-adapter/pi/runtime.js';
import {
  APPEND, ERROR_ATTEMPTS, HOOK, MODEL, PROVIDER, SYSTEM, TODO_RESULT, mcpFixture, restrictFetch,
  sessionRequest, startProvider, type CapturedRequest, type ChatRequest,
} from './fixtures.js';

function assertSurface(body: ChatRequest): void {
  assert.equal(body.model, MODEL);
  assert.equal(body.stream, true);
  const system = body.messages.find(message => message.role === 'system');
  assert.ok(system);
  assert.match(String(system.content), new RegExp(SYSTEM));
  assert.match(String(system.content), new RegExp(APPEND));
  assert.match(String(system.content), new RegExp(HOOK));
  // PI's own model section survives Cortex's replaced prompt plus the hook's returned prompt.
  assert.match(String(system.content), new RegExp(`<model>\\n[^<]*\\b${MODEL}\\b`));
  // Cortex wires MCP through its own bridge; PI's codemode extension is never loaded.
  assert.doesNotMatch(String(system.content), /<codemode>/);
  const tools = body.tools.map(tool => tool.function.name);
  assert.ok(!tools.includes('codemode'), 'codemode stays off in Cortex sessions');
  assert.equal(new Set(tools).size, tools.length, 'no duplicate tools after discovery');
  for (const name of ['todo_write', 'smoke_echo', 'read']) assert.ok(tools.includes(name), name);
  assert.ok(body.tools.find(tool => tool.function.name === 'todo_write')?.function.parameters);
  assert.ok(body.tools.find(tool => tool.function.name === 'smoke_echo')?.function.parameters);
}

function assertToolResults(body: ChatRequest, turn: number): void {
  const results = body.messages.filter(message => message.role === 'tool');
  assert.ok(results.some(message => message.tool_call_id === `todo_${turn}`
    && message.content === TODO_RESULT));
  assert.ok(results.some(message => message.tool_call_id === `echo_${turn}`
    && message.content === `MCP:echo-${turn}`));
  const calls = body.messages.flatMap(message => message.tool_calls ?? []);
  assert.ok(calls.some(call => call.id === `todo_${turn}` && call.function.name === 'todo_write'));
  assert.ok(calls.some(call => call.id === `echo_${turn}` && call.function.name === 'smoke_echo'));
}

function assertRequests(requests: CapturedRequest[], turn: number): void {
  assert.equal(requests.length, turn * 2, 'each prompt needs a tool call and final reply');
  const first = requests.at(-2)!.body;
  const followup = requests.at(-1)!.body;
  assertSurface(first);
  assertSurface(followup);
  assert.equal(first.messages.at(-1)?.role, 'user');
  assert.match(JSON.stringify(first.messages.at(-1)?.content), new RegExp(`smoke user sentinel ${turn}`));
  assertToolResults(followup, turn);
  if (turn === 1) return;
  const previous = requests.at(-3)!.body;
  assert.deepEqual(first.tools, previous.tools, 'schemas survive subsequent turns and resume');
  assert.deepEqual(first.messages.slice(0, previous.messages.length), previous.messages,
    'all previous system/user/assistant/tool messages remain intact');
  assert.ok(first.messages.some(message => message.role === 'assistant'
    && message.content === `finished-${turn - 1}`));
  assertToolResults(first, turn - 1);
}

function assertEvents(events: PiRawEvent[], quotas: CodexQuotaReading[]): void {
  assert.equal(events.filter(event => event.type === 'agent_end').length, 3);
  assert.deepEqual(events.filter(event => event.type === 'extension_error'), []);
  const completed = events.filter(event => event.type === 'tool_execution_end');
  assert.equal(completed.length, 6);
  assert.ok(completed.every(event => event.isError === false));
  assert.deepEqual(completed.map(event => event.toolName).sort(),
    ['smoke_echo', 'smoke_echo', 'smoke_echo', 'todo_write', 'todo_write', 'todo_write']);
  assert.ok(events.some(event => event.type === 'message_update'), 'streaming events forwarded');
  assert.equal(quotas.length, 6, 'real response headers trigger every quota callback');
  for (const reading of quotas) assert.deepEqual(reading, {
    provider: 'openai-codex', planType: 'smoke', status: 200,
    windows: [{ type: 'codex_primary', utilization: 0.25, resetsAt: 2000000000 }],
  });
}

async function assertTranscript(runtime: PiRuntimeHandle): Promise<string> {
  const file = runtime.session.sessionFile;
  assert.ok(file);
  const entries = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries[0].id, runtime.session.sessionId);
  const messages = entries.filter(entry => entry.type === 'message').map(entry => entry.message);
  assert.equal(messages.filter(message => message.role === 'toolResult').length, 4);
  assert.ok(messages.some(message => message.role === 'assistant'
    && message.content.some((block: { text?: string }) => block.text === 'finished-2')));
  return file;
}

function assertSessionDir(runtime: PiRuntimeHandle, request: { sessionDir: string }): void {
  // New sessions (fresh or resumed) keep Cortex's directory, never PI's per-cwd default.
  const manager = runtime.session.sessionManager;
  assert.equal(manager.getSessionDir(), request.sessionDir);
  assert.equal(manager.usesDefaultSessionDir(), false);
}

async function exercise(provider: Awaited<ReturnType<typeof startProvider>>): Promise<void> {
  const sdk = await loadPiSdk(); // Deliberately never mocked: same import as production.
  const request = await sessionRequest(process.env.HOME!, provider.baseUrl);
  const mcp = mcpFixture();
  const events: PiRawEvent[] = [];
  const quotas: CodexQuotaReading[] = [];
  const callbacks = { onEvent: (event: PiRawEvent) => events.push(event),
    onProviderQuota: (reading: CodexQuotaReading) => quotas.push(reading) };
  let runtime = await createPiRuntime(request, callbacks, { openBundledMcpServer: mcp.open });
  try {
    assert.ok(runtime.session instanceof sdk.AgentSession);
    assert.equal(runtime.session.agent?.state.model?.provider, PROVIDER);
    assertSessionDir(runtime, request);
    await runTurns(runtime, provider.requests);
    const sessionPath = await assertTranscript(runtime);
    const sessionId = runtime.session.sessionId;
    await runtime.dispose();
    runtime = await createPiRuntime({ ...request, sessionPath }, callbacks, { openBundledMcpServer: mcp.open });
    assert.equal(runtime.session.sessionId, sessionId);
    assertSessionDir(runtime, request);
    await runtime.session.prompt('smoke user sentinel 3: resume persisted history');
    assertRequests(provider.requests, 3);
    assertFinished(runtime, 3);
    assertEvents(events, quotas);
    assert.deepEqual(mcp.calls, [{ value: 'echo-1' }, { value: 'echo-2' }, { value: 'echo-3' }]);
  } finally {
    await runtime.dispose();
    await runtime.dispose(); // Idempotent cleanup must not close MCP twice.
  }
  assert.deepEqual(mcp.counts(), { opened: 2, closed: 2 });
}

function assertFinished(runtime: PiRuntimeHandle, turn: number): void {
  assert.equal(runtime.session.isStreaming, false);
  assert.equal(runtime.session.settingsManager?.getCacheWarmingMode(), 'off');
  const last = runtime.session.agent?.state.messages.at(-1);
  assert.ok(last?.role === 'assistant');
  assert.equal(last.stopReason, 'stop');
  assert.deepEqual(last.content, [{ type: 'text', text: `finished-${turn}` }]);
}

async function runTurns(runtime: PiRuntimeHandle, requests: CapturedRequest[]): Promise<void> {
  for (const turn of [1, 2]) {
    await runtime.session.prompt(`smoke user sentinel ${turn}: execute both tools`);
    assertRequests(requests, turn);
    assertFinished(runtime, turn);
  }
}

async function assertReleaseDefaults(): Promise<void> {
  const sdk = await loadPiSdk();
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(sdk.VERSION, manifest.dependencies['@earendil-works/pi-coding-agent']);
  const defaults = await loadPiDefaultModels(); // Real private model-resolver, not a fixture.
  const runtime = await sdk.ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  for (const provider of ['openai', 'azure', 'openai-codex']) {
    assert.equal(defaults[provider], 'gpt-6.2-sol');
    assert.ok(runtime.getModel(provider, defaults[provider]), `${provider} default is in the catalog`);
  }
}

async function assertFindPaths(): Promise<void> {
  const sdk = await loadPiSdk();
  const cwd = join(process.env.HOME!, 'find-workspace');
  for (const file of ['src/root.ts', 'pkg/src/nested.ts']) {
    await mkdir(join(cwd, file, '..'), { recursive: true });
    await writeFile(join(cwd, file), 'export {};\n');
  }
  const tool = sdk.createFindTool(cwd);
  const find = async (pattern: string, path = '.') => {
    const result = await tool.execute('find-smoke', { pattern, path });
    const text = result.content.find(block => block.type === 'text');
    assert.ok(text?.type === 'text');
    return text.text.split('\n').sort();
  };
  assert.deepEqual(await find('src/*.ts'), ['src/root.ts']);
  assert.deepEqual(await find('**/src/*.ts'), ['pkg/src/nested.ts', 'src/root.ts']);
  assert.deepEqual(await find('src/*.ts', 'pkg'), ['src/nested.ts']);
  assert.deepEqual(await find('*.ts'), ['pkg/src/nested.ts', 'src/root.ts']);
}

/**
 * Provider error responses reach `after_provider_response` once per attempt, retries included.
 * Only Codex quota headers are a reading: a non-Codex 429 stays silent, and a retried 500 below
 * 100% is a utilization update, never a quota rejection.
 */
async function exerciseErrorResponses(provider: Awaited<ReturnType<typeof startProvider>>): Promise<void> {
  const request = await sessionRequest(process.env.HOME!, provider.baseUrl, ERROR_ATTEMPTS.length);
  const events: PiRawEvent[] = [];
  const quotas: CodexQuotaReading[] = [];
  const runtime = await createPiRuntime({ ...request, sessionKey: 'sdk-smoke-errors' }, {
    onEvent: (event: PiRawEvent) => events.push(event),
    onProviderQuota: (reading: CodexQuotaReading) => quotas.push(reading),
  }, { openBundledMcpServer: mcpFixture().open });
  try {
    await runtime.session.prompt('smoke user sentinel: survive provider errors');
    assert.equal(provider.requests.length, ERROR_ATTEMPTS.length + 1, 'each error attempt was retried');
    const last = runtime.session.agent?.state.messages.at(-1);
    assert.ok(last?.role === 'assistant');
    assert.equal(last.stopReason, 'stop');
    assert.deepEqual(last.content, [{ type: 'text', text: 'recovered' }]);
    assert.deepEqual(events.filter(event => event.type === 'extension_error'), []);
    const windows = [{ type: 'codex_primary', utilization: 0.4, resetsAt: 2000000000 }];
    assert.deepEqual(quotas, [
      { provider: 'openai-codex', planType: 'smoke', status: 500, windows },
      { provider: 'openai-codex', planType: 'smoke', status: 200, windows },
    ]);
    const submitted: Array<Record<string, unknown>> = [];
    for (const reading of quotas) {
      await reportCodexQuota(reading, resolveQuotaSource({ provider: 'openai-codex', connection: null }), {
        submit: async (info) => { submitted.push(info); },
        usageStore: { update: async () => {} },
      });
    }
    assert.equal(submitted.length, 2);
    assert.ok(submitted.every(info => info.status === undefined), 'no quota rejection from retried errors');
  } finally {
    await runtime.dispose();
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--error-responses')) {
    const provider = await startProvider('errors');
    const network = restrictFetch(provider.baseUrl);
    try {
      await exerciseErrorResponses(provider);
      assert.deepEqual(provider.errors, []);
      assert.deepEqual(network.blocked, []);
      console.log(`PI_SDK_ERROR_RESPONSES_OK attempts=${provider.requests.length} quota=2 rejected=0`);
    } finally {
      network.restore();
      await provider.close();
    }
    return;
  }
  if (process.argv.includes('--find')) {
    await assertFindPaths();
    console.log('PI_SDK_FIND_OK relative=anchored globstar=nested basename=recursive');
    return;
  }
  const provider = await startProvider();
  const network = restrictFetch(provider.baseUrl);
  try {
    await assertReleaseDefaults();
    await exercise(provider);
    assert.deepEqual(provider.errors, []);
    assert.deepEqual(network.blocked, []);
    console.log(`PI_SDK_SMOKE_OK version=${(await loadPiSdk()).VERSION} requests=6 tools=6 quota=6`);
  } finally {
    network.restore();
    await provider.close();
  }
}

await main();
