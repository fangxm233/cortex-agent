import { afterAll, beforeAll, onTestFinished, test } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  resolveMcpComposition,
  type EngineSpec,
  type McpComposition,
} from '../src/agent-adapter/types.js';
import type { NormalizedEvent } from '../src/agent-adapter/normalize/event-types.js';
import { engineSpecFixture, type EngineSpecFixtureInput } from './engine-spec-fixture.js';
import {
  attemptFromFixture, runRequestFixture, specFromFixture, type RunRequestFixtureInput,
} from './run-request-fixture.js';
import { ClaudeAdapter } from '../src/agent-adapter/claude/adapter.js';
import { claudeProcessLaunch, launchFromSpec } from '../src/agent-adapter/claude/session-options.js';
import { claudePool } from './agent-adapter/claude-pool-fixture.js';
import { buildSpawnArgs, claudeRouteIdentity } from '../src/agent-adapter/claude/spawn-args.js';
import { PIAdapter } from '../src/agent-adapter/pi/adapter.js';
import { piPool } from './agent-adapter/pi-pool-fixture.js';
import {
  buildServerStates,
  pluginServerStateName,
} from '../src/agent-adapter/pi/mcp-bridge.js';
import { safeNativeComposite } from '@core/native-name.js';
import { buildSessionRequest, PI_MCP_COMPOSITION_ENV } from '../src/agent-adapter/pi/session-options.js';
import { makeFakeRuntimeFactory } from './agent-adapter/pi-fake-runtime.js';
import { generateMcpConfig } from '../src/core/config-generator.js';
import { CONFIG_DIR, DATA_DIR, INSTALL_ROOT } from '../src/core/paths.js';
import { resetSettingsForTests } from '../src/core/settings.js';
import { CONNECTIONS_FILE, writeConnections } from '../src/core/connections-file.js';
import type { ClaudeRoute } from '../src/domain/connections/claude-route.js';
import type { EngineSelection } from '../src/domain/agents/engine-selection.js';
import { buildEngineSpec } from '../src/domain/runs/engine-spec.js';
import { startAttempt } from '../src/domain/runs/attempt.js';
import { resolveRunRoute } from '../src/domain/runs/config-resolver.js';
import { engines } from '../src/domain/runs/engines.js';
import { generateConfigs, getResolvedPaths, type InitAnswers } from '../src/entry/init.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
// GOLDEN PROVENANCE: captured from base 63fe0dad's production spawn path, and compared against
// `claudeProcessLaunch` — the argv and env every Claude spawn is started with.
// AMENDED once, in --tools only: the built-in `Agent` was replaced by the cortex-core `agent` /
// `agent_stop` bridge pair, so every Claude spawn delegates through Cortex.
// AMENDED a second time, in `environment` only: CORTEX_BACKEND=claude was added so hooks can tell
// which backend loaded the AGENTS.md chain natively. The agents-md-injector defaults to the PI
// coverage model when the variable is absent, so a Claude spawn has to say so explicitly.
// AMENDED a third time, in `environment` only: CLAUDE_CONFIG_DIR=<CORTEX_HOME>/data/claude was added,
// so every host spawn runs against Cortex's own Claude config dir instead of the terminal's ~/.claude.
// AMENDED for engine selection, in `environment` only: CORTEX_PROFILE is removed; the selected
// model and mode join CORTEX_BACKEND. Null provider/thinking have no environment keys.
// AMENDED for connections, in `environment` only: CORTEX_MODE=plan became
// CORTEX_CONNECTION=subscription.
// AMENDED for the five-hour quota stop, in --settings only: it carries the quota-stop PostToolUse
// hook. (CORTEX_QUOTA_ROUTE follows the resolved route, which this capture does not have.)
// Everything else in the goldens is still the untouched base capture.
const DIRECT_GOLDEN = path.join(TEST_DIR, 'spawn-seam-direct.golden.json');
const FIXTURE_CONFIG: EngineSelection = {
  model: 'claude-fixture', backend: 'claude', connection: 'subscription', provider: null, thinking: null,
};
const originalEnv = { ...process.env };

beforeAll(() => {
  rmSync(path.join(DATA_DIR, 'rules'), { recursive: true, force: true });
  rmSync(path.join(CONFIG_DIR, 'hooks'), { recursive: true, force: true });
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true });
  // The seeded models.json (default + favorites, no delegation entry) narrows the Claude list the
  // MCP sidecar is handed, which a home without one never writes into the spawn environment.
  rmSync(path.join(CONFIG_DIR, 'models.json'), { force: true });
  mkdirSync(path.join(CONFIG_DIR, 'hooks'), { recursive: true });
  resetSettingsForTests();
});

afterAll(() => {
  replaceEnvironment(originalEnv);
  resetSettingsForTests();
});

function replaceEnvironment(values: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, values);
}

/** Seals the built-in hooks and rules out of the capture, so its hook surface stays the empty one
 *  of a home without hooks. The test sets it; the spawn does not, so it is not part of the golden. */
const SEAL = 'CORTEX_CONFIG_IMMUTABLE';

function deterministicEnvironment(): void {
  replaceEnvironment({
    PATH: '/usr/bin:/bin',
    HOME: '/fixture/home',
    LANG: 'C',
    CORTEX_HOME: '/fixture/cortex-home',
    [SEAL]: '1',
  });
  resetSettingsForTests();
}

function sortedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== SEAL)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function canonicalize(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll(DATA_DIR, '<CORTEX_HOME>').replaceAll(INSTALL_ROOT, '<INSTALL_ROOT>');
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, canonicalize(item)]),
  );
}

/** The child a spec launches, through the same function every Claude spawn uses. */
function childLaunch(spec: EngineSpec): { args: string[]; env: NodeJS.ProcessEnv } {
  return claudeProcessLaunch(launchFromSpec(spec));
}

function childEnvironment(spec: EngineSpec): NodeJS.ProcessEnv {
  return childLaunch(spec).env;
}

function resolvedGolden(spec: EngineSpec): string {
  const launch = childLaunch(spec);
  const output = canonicalize({
    argv: launch.args,
    environment: sortedEnvironment(launch.env),
  });
  return `${JSON.stringify(output, null, 2)}\n`;
}

function directSpawnConfig(): EngineSpec {
  const spec = specFromFixture({
    channel: 'general',
    sessionId: '11111111-1111-4111-8111-111111111111',
    sessionKey: 'direct-fixture',
    trackSessionId: 'tracked-direct',
    executionId: 'exec-direct',
  }, FIXTURE_CONFIG);
  spec.resume.resume = false;
  return spec;
}

/**
 * Drive ONE attempt the way production does — the step inside `startRun` — with a flat literal.
 * This is the seam the spawn-seam suite uses wherever it used to call `facade._test.runWithAdapter`:
 * the pool is the daemon's own (`engines`), so cleanup is `engines.close(sessionKey)`.
 */
function runAttemptFixture(
  partial: RunRequestFixtureInput,
  route?: ClaudeRoute,
): ReturnType<typeof startAttempt> {
  return startAttempt({
    request: runRequestFixture(partial, FIXTURE_CONFIG),
    attempt: attemptFromFixture(partial, FIXTURE_CONFIG),
    executionId: partial.executionId ?? null,
    route,
    onEvent: () => {},
  });
}

function mcpConfigPaths(argv: string[]): string[] {
  const start = argv.indexOf('--mcp-config');
  assert.ok(start >= 0, '--mcp-config must be present');
  const paths: string[] = [];
  for (let index = start + 1; index < argv.length; index += 1) {
    if (argv[index].startsWith('--')) break;
    paths.push(argv[index]);
  }
  return paths;
}

function declaredServers(composition: McpComposition): string[] {
  const argv = buildSpawnArgs({
    tools: null,
    needsResume: false,
    sessionId: `fixture-${composition}`,
    mcpComposition: composition,
  });
  assert.ok(argv.includes('--strict-mcp-config'));
  const names = mcpConfigPaths(argv).flatMap((configPath) => {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return Object.keys(parsed.mcpServers);
  });
  return [...new Set(names)].sort();
}

test('resolveMcpComposition defaults to the direct surface', () => {
  assert.equal(resolveMcpComposition(undefined), 'direct');
  assert.equal(resolveMcpComposition('none'), 'none');
});

test('buildEngineSpec carries isolated one-shot values', () => {
  const explicit = specFromFixture({
    cwd: '/fixture/task',
    mcpComposition: 'none',
    mcpConfigPaths: ['/fixture/mcp-empty.json'],
    disableHooks: true,
    streamDeltas: false,
    captureTranscriptLogs: false,
    loadCortexRules: false,
    recordCost: false,
  }, FIXTURE_CONFIG);

  assert.equal(explicit.cwd, '/fixture/task');
  assert.equal(explicit.mcp.composition, 'none');
  assert.deepEqual(explicit.mcp.configPaths, ['/fixture/mcp-empty.json']);
  assert.equal(explicit.flags.disableHooks, true);
  assert.equal(explicit.flags.streamDeltas, false);
  assert.equal(explicit.flags.captureTranscripts, false);
  assert.equal(explicit.prompt.append, undefined);
});

test('buildEngineSpec canonicalizes a declared MCP tool allowlist', () => {
  const spec = specFromFixture({
    mcpToolAllowlist: ['current_time', 'cost_query', 'current_time'],
  }, FIXTURE_CONFIG);
  assert.deepEqual(spec.mcp.allowlist, ['cost_query', 'current_time']);
});

test('restricted one-shot options override MCP paths and disable hooks', () => {
  const argv = buildSpawnArgs({
    tools: 'Bash,Read', needsResume: false, sessionId: 'one-shot',
    mcpComposition: 'none', mcpConfigPaths: ['/fixture/mcp-empty.json'],
    disableHooks: true, streamDeltas: false,
  });
  assert.deepEqual(mcpConfigPaths(argv), ['/fixture/mcp-empty.json']);
  assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]), { hooks: {} });
});

const PORTABLE_ROOT = path.join(DATA_DIR, 'plugins', 'portable-spawn-fixture');
const LEGACY_ROOT = path.join(DATA_DIR, 'plugins', 'legacy-spawn-fixture');
const UNMANAGED_ROOT = path.join(DATA_DIR, 'unmanaged-spawn-fixture');
const RUNTIME_MCP_PATHS = ['/fixture/mcp exact-a.json', '/fixture/mcp exact-b.json'];
const PORTABLE_SERVER_NAME = safeNativeComposite(
  ['portable-spawn-fixture', 'spawn'],
  'plugin',
);

function writeJsonFixture(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function writePortableSkillPlugin(
  root: string,
  name: string,
  skill: string,
  description: string,
): void {
  mkdirSync(path.join(root, 'skills', skill), { recursive: true });
  writeJsonFixture(path.join(root, 'plugin.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name,
  });
  writeFileSync(path.join(root, 'skills', skill, 'SKILL.md'), [
    '---',
    `name: ${skill}`,
    `description: ${description}`,
    '---',
    `# ${skill}`,
    '',
  ].join('\n'));
}

function removePluginRuntimeFixture(): void {
  rmSync(PORTABLE_ROOT, { recursive: true, force: true });
  rmSync(LEGACY_ROOT, { recursive: true, force: true });
  rmSync(UNMANAGED_ROOT, { recursive: true, force: true });
}

function installPluginRuntimeFixture(): void {
  writePortableSkillPlugin(
    PORTABLE_ROOT,
    'portable-spawn-fixture',
    'portable-skill',
    'portable spawn fixture skill.',
  );
  writeJsonFixture(path.join(PORTABLE_ROOT, 'mcp.json'), {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { spawn: { type: 'sse', url: 'https://spawn.example.com/sse' } },
  });
  mkdirSync(path.join(LEGACY_ROOT, '.claude-plugin'), { recursive: true });
  writeJsonFixture(
    path.join(LEGACY_ROOT, '.claude-plugin', 'plugin.json'),
    { name: 'legacy-spawn-fixture' },
  );
  mkdirSync(UNMANAGED_ROOT, { recursive: true });
}

function pluginRuntimeSpawnOptions() {
  return {
    channel: 'general',
    pluginDirs: [
      'plugins/portable-spawn-fixture',
      'plugins/legacy-spawn-fixture',
      UNMANAGED_ROOT,
    ],
    mcpConfigPaths: RUNTIME_MCP_PATHS,
    loadCortexRules: false,
  };
}

function assertFingerprint(spec: EngineSpec): void {
  assert.equal(typeof spec.plugins.fingerprint, 'string');
  assert.ok(spec.plugins.fingerprint!.length > 0);
}

function assertClaudePluginRuntime(spec: EngineSpec): void {
  assert.deepEqual(spec.mcp.configPaths, RUNTIME_MCP_PATHS);
  assert.equal(spec.plugins.dirs?.length, 3);
  assert.ok(spec.plugins.dirs?.[0].includes(path.join('plugin-runtime', 'claude')));
  assert.deepEqual(spec.plugins.dirs?.slice(1), [LEGACY_ROOT, UNMANAGED_ROOT]);
  assert.equal(spec.plugins.skillDirs, undefined);
  assert.deepEqual(spec.mcp.servers?.map((server) => server.name), [PORTABLE_SERVER_NAME]);
  assertFingerprint(spec);
}

function assertPiPluginRuntime(spec: EngineSpec): void {
  assert.deepEqual(spec.mcp.configPaths, RUNTIME_MCP_PATHS);
  assert.deepEqual(spec.plugins.dirs, [LEGACY_ROOT, UNMANAGED_ROOT]);
  assert.equal(spec.plugins.skillDirs?.length, 1);
  assert.ok(spec.plugins.skillDirs?.[0].includes(path.join('plugin-runtime', 'pi')));
  assert.notEqual(spec.plugins.skillDirs?.[0], path.join(PORTABLE_ROOT, 'skills', 'portable-skill'));
  assert.deepEqual(spec.mcp.servers?.map((server) => server.name), [PORTABLE_SERVER_NAME]);
  assertFingerprint(spec);
}

function assertPortableRuntimePropagation(): void {
  removePluginRuntimeFixture();
  try {
    installPluginRuntimeFixture();
    const options = pluginRuntimeSpawnOptions();
    const claude = specFromFixture(options, FIXTURE_CONFIG);
    const pi = specFromFixture(options, {
      model: 'pi-fixture', backend: 'pi', connection: null, provider: 'anthropic',
    });
    assertClaudePluginRuntime(claude);
    assertPiPluginRuntime(pi);
    assert.notEqual(pi.plugins.fingerprint, claude.plugins.fingerprint);
  } finally {
    removePluginRuntimeFixture();
  }
}

test(
  'buildEngineSpec resolves plugin runtime per backend and preserves explicit mcpConfigPaths',
  assertPortableRuntimePropagation,
);

function assertChannelPluginFiltering(): void {
  const pluginRoot = path.join(DATA_DIR, 'plugins', 'cortex-feishu');
  rmSync(pluginRoot, { recursive: true, force: true });
  try {
    writePortableSkillPlugin(
      pluginRoot,
      'cortex-feishu',
      'feishu-skill',
      'feishu fixture skill.',
    );
    const spec = specFromFixture({
      channel: 'general', pluginDirs: ['plugins/cortex-feishu'], loadCortexRules: false,
    }, FIXTURE_CONFIG);
    assert.equal(spec.plugins.dirs, undefined);
    assert.equal(spec.plugins.fingerprint, undefined);
  } finally {
    rmSync(pluginRoot, { recursive: true, force: true });
  }
}

test('channel-scoped plugin filtering happens before runtime projection', assertChannelPluginFiltering);

function assertMalformedPluginDirsIgnored(): void {
  const spec = specFromFixture({
    channel: 'general',
    pluginDirs: 'plugins/not-an-array' as never,
    loadCortexRules: false,
  }, FIXTURE_CONFIG);

  assert.equal(spec.plugins.dirs, undefined);
  assert.equal(spec.plugins.fingerprint, undefined);
}

test(
  'buildEngineSpec ignores malformed pluginDirs values instead of crashing',
  assertMalformedPluginDirsIgnored,
);

const SELECTION_ENV_KEYS = [
  'CORTEX_BACKEND', 'CORTEX_MODEL', 'CORTEX_PROVIDER', 'CORTEX_THINKING', 'CORTEX_CONNECTION',
  'CORTEX_MODE', 'CORTEX_PROFILE',
] as const;

function piSessionRequest(spec: EngineSpec) {
  return buildSessionRequest(spec, {
    agentDir: path.join(DATA_DIR, 'pi'), sessionDir: path.join(DATA_DIR, 'pi-sessions'),
    sessionPath: null, cwd: DATA_DIR, streamDeltas: false,
  });
}

test.each([
  { ...FIXTURE_CONFIG },
  { ...FIXTURE_CONFIG, thinking: 'high', connection: 'api' },
  { ...FIXTURE_CONFIG, backend: 'pi' as const, provider: 'deepseek', connection: null },
  { ...FIXTURE_CONFIG, backend: 'pi' as const, provider: 'deepseek', connection: null, thinking: 'high' },
])('launch context reflects $backend selection thinking=$thinking connection=$connection', (selection) => {
  onTestFinished(overrideEnvironment(Object.fromEntries(
    SELECTION_ENV_KEYS.map(key => [key, 'stale-parent-value']),
  )));
  const spec = specFromFixture({ loadCortexRules: false }, selection);
  const env = selection.backend === 'claude' ? childEnvironment(spec) : piSessionRequest(spec).env;
  assert.deepEqual(Object.fromEntries(SELECTION_ENV_KEYS.map(key => [key, env[key]])), {
    CORTEX_BACKEND: selection.backend,
    CORTEX_MODEL: selection.model,
    CORTEX_PROVIDER: selection.provider ?? undefined,
    CORTEX_THINKING: selection.thinking ?? undefined,
    CORTEX_CONNECTION: selection.connection ?? undefined,
    CORTEX_MODE: undefined,
    CORTEX_PROFILE: undefined,
  });
});

test('ordinary direct spawn argv and environment match the base golden byte-for-byte', () => {
  deterministicEnvironment();
  try {
    assert.equal(resolvedGolden(directSpawnConfig()), readFileSync(DIRECT_GOLDEN, 'utf8'));
  } finally {
    replaceEnvironment(originalEnv);
    resetSettingsForTests();
  }
});

test('the empty composition is strict and exposes no MCP servers', () => {
  generateMcpConfig();
  assert.deepEqual(declaredServers('none'), []);
});

test('initialization writes the empty MCP composition file', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cortex-init-composition-'));
  const paths = getResolvedPaths(root);
  const answers: InitAnswers = {
    lang: 'en', backends: ['claude'], machineName: 'fixture', gpuCount: 0,
    platforms: [], usageSharing: { enabled: false }, installService: false,
  };
  mkdirSync(paths.CONFIG_DIR, { recursive: true });
  mkdirSync(paths.STORE_DIR, { recursive: true });
  try {
    generateConfigs(paths, answers, false);
    const empty = JSON.parse(readFileSync(path.join(paths.CONFIG_DIR, 'mcp-config-empty.json'), 'utf8'));
    assert.deepEqual(Object.keys(empty.mcpServers), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function stubBackendChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  Object.assign(child, {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true,
  });
  return child;
}

test('PI carries the empty MCP composition strictly', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-strict-'));
  const fake = makeFakeRuntimeFactory();
  const adapter = new PIAdapter(fake.factory, root);

  piPool(adapter).open(engineSpecFixture({
    sessionId: null, sessionKey: 'pi-none', resume: false,
    mcpComposition: 'none',
  }));
  const { env, pluginMcpServers } = fake.requests[0];
  assert.equal(env[PI_MCP_COMPOSITION_ENV], 'none');
  assert.deepEqual(buildServerStates(env, pluginMcpServers), []);
  rmSync(root, { recursive: true, force: true });
});

function spawnPrivatePluginServer(adapter: PIAdapter): void {
  piPool(adapter).open(engineSpecFixture({
    sessionId: null,
    sessionKey: 'pi-plugin-mcp',
    resume: false,
    mcpComposition: 'direct',
    mcpServers: [{
      name: 'portable-private',
      type: 'stdio',
      command: '/opt/private-server',
      args: ['--token', 'secret-arg'],
      env: { API_KEY: 'secret-env' },
      cwd: '/opt/private-cwd',
    }],
  }));
}

test(
  'PI adapter keeps private plugin MCP config out of the session env and the bridge resolves namespaced plugin states from the request',
  () => {
    const fake = makeFakeRuntimeFactory();
    spawnPrivatePluginServer(new PIAdapter(fake.factory, mkdtempSync(path.join(tmpdir(), 'pi-plugin-mcp-'))));
    assert.equal(fake.requests.length, 1);
    const { env, pluginMcpServers } = fake.requests[0];
    // The session env reaches hook scripts and plugin server processes; a plugin's own secrets
    // must not leak into it.
    for (const value of Object.values(env)) {
      assert.ok(!String(value).includes('secret-arg'));
      assert.ok(!String(value).includes('secret-env'));
    }
    assert.deepEqual(pluginMcpServers.map((server) => server.name), ['portable-private']);
    const states = buildServerStates(env, pluginMcpServers).map(state => state.name);
    assert.deepEqual(states, ['core', pluginServerStateName('portable-private')]);
  },
);

function benchmarkSpec(cap: number | undefined, benchmark = true, backend: 'claude' | 'pi' = 'pi'): EngineSpec {
  const request = runRequestFixture({
    sessionKey: `benchmark-cap-${cap ?? 'default'}`, loadCortexRules: false,
    benchmarkMaxOutputTokens: cap,
  }, {
    backend, model: 'deepseek-v4-flash', provider: backend === 'pi' ? 'deepseek' : null,
    connection: backend === 'pi' ? null : 'subscription', thinking: 'high',
  });
  if (benchmark) request.benchmark = {
    identityDirective: '',
    evidenceContext: {
      schema_version: 'cortex-production-benchmark-evidence-context/1',
      trial_id: 'spawn-trial', root_run_id: 'spawn-root', bundle_manifest_hash: 'a'.repeat(64),
      model_execution: {
        cli_name: backend, cli_version: 'fixture', model_alias_policy: null,
        max_output_tokens: cap ?? null,
      },
    },
  };
  return buildEngineSpec(request, request.selection);
}

test.each([
  ['pi', true, 8192], ['pi', false, undefined], ['claude', true, undefined],
] as const)('output cap reaches only benchmark PI specs: %s benchmark=%s', (backend, benchmark, expected) => {
  assert.equal(benchmarkSpec(8192, benchmark, backend).model.benchmarkMaxOutputTokens, expected);
});

test('PI benchmark caps reach individual runtimes without mutating the shared catalog', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-spawn-benchmark-'));
  const agentDir = path.join(root, 'agent');
  const fake = makeFakeRuntimeFactory();
  const catalog = () => ({ providers: { deepseek: { baseUrl: 'https://deepseek-relay.invalid' } }, runtimeKeys: {} });
  const adapter = new PIAdapter(fake.factory, path.join(root, 'sessions'), { agentDir, catalog });
  const pool = piPool(adapter);
  const caps = [undefined, 8192, 4096, undefined];
  t.onTestFinished(async () => {
    for (const key of pool.listSessions()) await pool.close(key);
    rmSync(root, { recursive: true, force: true });
  });
  let written: string | undefined;
  for (const [index, cap] of caps.entries()) {
    const spec = benchmarkSpec(cap, cap !== undefined);
    spec.engineKey = `benchmark-isolated-${index}`;
    pool.open(spec);
    assert.equal(fake.requests[index].benchmarkMaxOutputTokens, cap);
    const current = readFileSync(path.join(agentDir, 'models.json'), 'utf8');
    written ??= current;
    assert.equal(current, written, 'a per-session output cap may not rewrite the shared model catalog');
  }
  assert.deepEqual(fake.requests.map(request => request.benchmarkMaxOutputTokens), caps);
});

test('retired PI options cannot reach the runtime request', (t) => {
  // PI has no Claude route, so its env is the inherited one: clear what the test process brought.
  t.onTestFinished(clearRouteEnvironment());
  const spec = retiredFieldsSpec({
    ...FIXTURE_CONFIG, backend: 'pi', provider: 'deepseek', connection: null, thinking: 'high',
  }, undefined);
  const request = piSessionRequest(spec);
  assert.equal(request.thinking, 'high');
  assert.equal(request.benchmarkMaxOutputTokens, undefined);
  assert.equal(request.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(request.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(request.env.CORTEX_PROFILE, undefined);
  assert.ok(!('extraOption' in request));
  assert.ok(!('extraEnv' in request));
});

function installFakeClaude(binDir: string): void {
  const fakeClaude = path.join(binDir, 'claude');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.env.CWD_MARKER) writeFileSync(process.env.CWD_MARKER, process.cwd());
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  if (process.env.EMIT_CONTEXT_USAGE === '1') {
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: {
      model: 'claude-opus-5', usage: { input_tokens: 25000,
        cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    } } }));
  }
  const usage = process.env.EMIT_TOKEN_USAGE === '1' ? {
    input_tokens: 10, output_tokens: 5,
    cache_creation_input_tokens: 3, cache_read_input_tokens: 7,
  } : undefined;
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
    session_id: request.session_id, result: 'ok', total_cost_usd: 0, num_turns: 1,
    usage, modelUsage: usage ? { 'claude-sonnet-4-5-20250929': {} } : undefined }));
});
`);
  chmodSync(fakeClaude, 0o755);
}

function installDelayedCloseFakeClaude(binDir: string): void {
  const fakeClaude = path.join(binDir, 'claude');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const marker = process.env.SESSION_MARKER;
const record = (event) => appendFileSync(marker, JSON.stringify({ event, pid: process.pid,
  cwd: process.cwd() }) + '\\n');
record('started');
process.stdin.resume();
process.stdin.on('end', () => setTimeout(() => { record('closing'); process.exit(0); }, 50));
`);
  chmodSync(fakeClaude, 0o755);
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface SessionMarkerEvent {
  event: 'started' | 'closing';
  pid: number;
  cwd: string;
}

function readSessionMarker(file: string): SessionMarkerEvent[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionMarkerEvent);
}

function overrideEnvironment(values: Record<string, string>): () => void {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function probeContextUsage(adapter: ClaudeAdapter, key: string, cwd: string) {
  const engine = claudePool(adapter).open(engineSpecFixture({
    sessionId: null, sessionKey: key, resume: false, cwd, model: 'claude-opus-5[1m]',
  }));
  // The assertion below is about the raw protocol record, so it reads the engine's normalized
  // tap rather than the translated run stream.
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'usage probe' }, {
    awaitBackground: 'none', onNormalizedEvent: (event) => raw.push(event),
  });
  await run.result;
  run.cancel();
  return raw.find((event) => event.type === 'context_usage');
}

async function runCwdProbe(marker: string, sessionKey: string, cwd?: string): Promise<void> {
  process.env.CWD_MARKER = marker;
  try {
    await runAttemptFixture({
      channel: sessionKey, sessionKey, cwd, promptText: 'cwd request',
    }).foreground;
  } finally {
    await engines.close(sessionKey);
  }
}

test('Claude print uses an injected process spawner without changing argv or cwd', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cortex-spawn-injected-'));
  const binDir = path.join(root, 'bin');
  const cwd = path.join(root, 'task');
  const marker = path.join(root, 'cwd.txt');
  mkdirSync(cwd, { recursive: true });
  installFakeClaude(binDir);
  const restore = overrideEnvironment({
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    CWD_MARKER: marker,
  });
  const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
  t.onTestFinished(async () => {
    await engines.close('injected-spawner');
    restore();
    rmSync(root, { recursive: true, force: true });
  });

  const processSpawner = ((command: string, args: string[], options: any) => {
    calls.push({ command, args, cwd: options.cwd });
    return { process: spawn(command, args, options) };
  }) as any;
  await runAttemptFixture({
    channel: 'injected-spawner', sessionKey: 'injected-spawner', cwd, processSpawner,
    promptText: 'probe',
  }).foreground;

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'claude');
  assert.equal(calls[0].cwd, cwd);
  assert.equal(readFileSync(marker, 'utf8'), cwd);
});

test('Claude daemon print mode reports cache-inclusive input tokens', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cortex-spawn-accounting-'));
  const binDir = path.join(root, 'bin');
  installFakeClaude(binDir);
  const restore = overrideEnvironment({
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    EMIT_TOKEN_USAGE: '1',
  });
  const adapter = new ClaudeAdapter();
  t.onTestFinished(async () => {
    await claudePool(adapter).close('print-accounting');
    restore();
    rmSync(root, { recursive: true, force: true });
  });
  const engine = claudePool(adapter).open(engineSpecFixture({ sessionId: null, sessionKey: 'print-accounting', resume: false }));
  const raw: NormalizedEvent[] = [];
  const run = engine.run({ text: 'accounting probe' }, {
    awaitBackground: 'none', onNormalizedEvent: (event) => raw.push(event),
  });
  await run.result;
  run.cancel();
  const cost = raw.find((event) => event.type === 'cost_record');
  assert.deepEqual(cost, {
    type: 'cost_record', provider: 'anthropic', model: 'claude-sonnet-4-5-20250929',
    tokens_in: 10 + 3 + 7, tokens_out: 5,
    prompt_tokens: 10 + 3 + 7, cached_tokens: 7,
    input_tokens: 10, output_tokens: 5,
    cache_read_tokens: 7, cache_creation_tokens: 3,
    provider_requests: 1, cost_usd: 0,
  });
});

test('Claude print subprocess uses the requested cwd and preserves the default cwd', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cortex-spawn-cwd-'));
  const binDir = path.join(root, 'bin');
  const requestedCwd = path.join(root, 'task');
  const requestedMarker = path.join(root, 'requested-cwd.txt');
  const defaultMarker = path.join(root, 'default-cwd.txt');
  mkdirSync(requestedCwd, { recursive: true });
  installFakeClaude(binDir);

  const previousPath = process.env.PATH;
  const previousMarker = process.env.CWD_MARKER;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ''}`;
  t.onTestFinished(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousMarker === undefined) delete process.env.CWD_MARKER;
    else process.env.CWD_MARKER = previousMarker;
    rmSync(root, { recursive: true, force: true });
  });

  await runCwdProbe(requestedMarker, 'cwd-requested', requestedCwd);
  assert.equal(readFileSync(requestedMarker, 'utf8'), requestedCwd);
  await runCwdProbe(defaultMarker, 'cwd-default');
  assert.equal(readFileSync(defaultMarker, 'utf8'), DATA_DIR);
});

test('Claude context usage reads autoCompactWindow from the requested cwd', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cortex-context-cwd-'));
  const binDir = path.join(root, 'bin');
  const cwd = path.join(root, 'task');
  const key = 'context-cwd';
  mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  mkdirSync(path.join(root, 'user-config'), { recursive: true });
  writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"autoCompactWindow":100000}\n');
  installFakeClaude(binDir);
  const restore = overrideEnvironment({
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    CWD_MARKER: path.join(root, 'cwd.txt'),
    EMIT_CONTEXT_USAGE: '1',
    CLAUDE_CONFIG_DIR: path.join(root, 'user-config'),
  });
  const adapter = new ClaudeAdapter();
  t.onTestFinished(async () => {
    await claudePool(adapter).close(key);
    restore();
    rmSync(root, { recursive: true, force: true });
  });

  assert.deepEqual(await probeContextUsage(adapter, key, cwd), {
    type: 'context_usage', usedTokens: 25_000, contextWindow: 100_000,
    percent: 25, accuracy: 'exact',
  });
});

interface ReplacementCase {
  label: string;
  initial: { cwdSuffix: string; composition: McpComposition };
  replacement: { cwdSuffix: string; composition: McpComposition };
}

const replacementCases: ReplacementCase[] = [
  { label: 'cwd', initial: { cwdSuffix: 'first', composition: 'direct' },
    replacement: { cwdSuffix: 'second', composition: 'direct' } },
  { label: 'composition', initial: { cwdSuffix: 'same', composition: 'direct' },
    replacement: { cwdSuffix: 'same', composition: 'none' } },
];

interface ReplacementFixture {
  root: string;
  marker: string;
  key: string;
  initialCwd: string;
  replacementCwd: string;
  adapter: ClaudeAdapter;
  restoreEnvironment: () => void;
}

function createReplacementFixture(item: ReplacementCase): ReplacementFixture {
  const root = mkdtempSync(path.join(tmpdir(), `cortex-session-replace-${item.label}-`));
  const binDir = path.join(root, 'bin');
  const initialCwd = path.join(root, item.initial.cwdSuffix);
  const replacementCwd = path.join(root, item.replacement.cwdSuffix);
  const marker = path.join(root, 'sessions.jsonl');
  mkdirSync(initialCwd, { recursive: true });
  mkdirSync(replacementCwd, { recursive: true });
  installDelayedCloseFakeClaude(binDir);
  const restoreEnvironment = overrideEnvironment({
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    SESSION_MARKER: marker,
  });
  return { root, marker, key: `replacement-${item.label}`, initialCwd,
    replacementCwd, adapter: new ClaudeAdapter(), restoreEnvironment };
}

function spawnReplacementSession(
  fixture: ReplacementFixture,
  cwd: string,
  composition: McpComposition,
): void {
  claudePool(fixture.adapter).open(engineSpecFixture({
    sessionId: null, sessionKey: fixture.key, resume: false, cwd, mcpComposition: composition,
  }));
}

async function assertReplacementSurvives(
  fixture: ReplacementFixture,
  item: ReplacementCase,
): Promise<void> {
  spawnReplacementSession(fixture, fixture.initialCwd, item.initial.composition);
  await waitFor(
    () => readSessionMarker(fixture.marker).filter((event) => event.event === 'started').length === 1,
    `${item.label} initial process did not start`,
  );
  const oldPid = readSessionMarker(fixture.marker).find((event) => event.event === 'started')!.pid;
  spawnReplacementSession(fixture, fixture.replacementCwd, item.replacement.composition);
  await waitFor(
    () => readSessionMarker(fixture.marker).filter((event) => event.event === 'started').length === 2,
    `${item.label} replacement process did not start`,
  );
  await waitFor(() => !existsSync(`/proc/${oldPid}`), `${item.label} old process did not close`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(claudePool(fixture.adapter).listSessions().includes(fixture.key),
    `${item.label} replacement was removed from the pool`);
}

async function cleanupReplacementFixture(fixture: ReplacementFixture): Promise<void> {
  await claudePool(fixture.adapter).close(fixture.key);
  const started = readSessionMarker(fixture.marker).filter((event) => event.event === 'started');
  for (const event of started) {
    try { process.kill(event.pid, 'SIGTERM'); } catch {}
  }
  fixture.restoreEnvironment();
  rmSync(fixture.root, { recursive: true, force: true });
}

async function runReplacementProbe(item: ReplacementCase): Promise<void> {
  const fixture = createReplacementFixture(item);
  try {
    await assertReplacementSurvives(fixture, item);
  } finally {
    await cleanupReplacementFixture(fixture);
  }
}

test.each(replacementCases)(
  'a delayed old-session close cannot unregister its $label replacement',
  runReplacementProbe,
);

// --- per-spawn connection route: the route travels with one spawn, never through the daemon env ---

const RELAY_KEY = 'sk-fixture-relay-key';
const BEARER_KEY = 'fixture-bearer-token';
const API_KEY = 'sk-ant-fixture-api-key';
const RELAY_URL = 'https://relay.invalid';
const BEARER_URL = 'https://bearer-relay.invalid';
const STALE_ROUTE_URL = 'https://stale-daemon.invalid';
const STALE_DAEMON_KEY = 'sk-fixture-stale-daemon-key';
const ROUTE_ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
] as const;
const ALL_ROUTE_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];

/** Three stored Claude connections in this suite's own CORTEX_HOME: a key relay, a bearer relay
 *  and the official API on a key. */
function writeRouteConnections(): void {
  writeConnections([
    { id: 'relay', backend: 'claude', label: 'Relay', baseUrl: RELAY_URL, authStyle: 'x-api-key', key: RELAY_KEY, billing: 'metered' },
    { id: 'bearer', backend: 'claude', label: 'Bearer', baseUrl: BEARER_URL, authStyle: 'bearer', key: BEARER_KEY, billing: 'metered' },
    { id: 'api', backend: 'claude', label: 'API', authStyle: 'x-api-key', key: API_KEY, billing: 'metered' },
  ]);
}

/** Pins every input a route could leak from — a stale daemon base URL and key, no inherited OAuth
 *  token — and writes the connections, so a resolved route is a function of the connection alone. */
function pinRouteEnvironment(): () => void {
  const restoreEnvironment = clearRouteEnvironment();
  process.env.ANTHROPIC_API_KEY = STALE_DAEMON_KEY;
  process.env.ANTHROPIC_BASE_URL = STALE_ROUTE_URL;
  writeRouteConnections();
  return () => {
    restoreEnvironment();
    rmSync(CONNECTIONS_FILE, { force: true });
  };
}

/** Delete every Anthropic routing variable the test process inherited; returns the restore. */
function clearRouteEnvironment(): () => void {
  const previous = ROUTE_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of ROUTE_ENV_KEYS) delete process.env[key];
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function connectionConfig(connection: string, overrides: Partial<EngineSelection> = {}): EngineSelection {
  return { ...FIXTURE_CONFIG, connection, ...overrides };
}

function routeSpawnConfig(
  key: string,
  route: ClaudeRoute | undefined,
  config: EngineSelection = FIXTURE_CONFIG,
): EngineSpec {
  return specFromFixture({
    channel: key, sessionKey: key, sessionId: `${key}-session`, loadCortexRules: false,
  }, config, route);
}

/** Simulates another writer repointing the daemon between this spawn's route resolution and its
 *  actual launch — the K-053 race, reproduced deterministically. */
function repointDaemonGlobals(): void {
  process.env.ANTHROPIC_BASE_URL = STALE_ROUTE_URL;
  process.env.ANTHROPIC_API_KEY = STALE_DAEMON_KEY;
}

test('two concurrent spawns on different connections cannot cross-contaminate', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const subscription = resolveRunRoute(FIXTURE_CONFIG);
  const relay = resolveRunRoute(connectionConfig('relay'));
  assert.equal(process.env.ANTHROPIC_BASE_URL, STALE_ROUTE_URL,
    'resolving a route may not repoint the daemon: that global is what the usage probe inherits');
  assert.equal(process.env.ANTHROPIC_API_KEY, STALE_DAEMON_KEY);

  // An unrelated writer flips the global while the two spawns launch; neither may read it.
  repointDaemonGlobals();
  const subscriptionEnv = childEnvironment(routeSpawnConfig('route-subscription', subscription));
  delete process.env.ANTHROPIC_API_KEY;
  const relayEnv = childEnvironment(routeSpawnConfig('route-relay', relay, connectionConfig('relay')));

  assert.equal(subscriptionEnv.ANTHROPIC_BASE_URL, undefined);
  assert.equal(subscriptionEnv.ANTHROPIC_API_KEY, undefined,
    'the subscription spawn must not inherit the key sitting in the daemon env when it launches');
  assert.equal(relayEnv.ANTHROPIC_BASE_URL, RELAY_URL);
  assert.equal(relayEnv.ANTHROPIC_API_KEY, RELAY_KEY,
    'the relay spawn must carry its own key even though the daemon env has none when it launches');
});

test('the subscription route deletes every inherited credential and the base URL', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const spawn = routeSpawnConfig('route-subscription-direct', resolveRunRoute(FIXTURE_CONFIG));

  assert.deepEqual(spawn.route, { anthropicBaseUrl: undefined, connection: 'subscription' });
  assert.equal(spawn.env.sets, undefined, 'the subscription carries no placeholder key');
  assert.deepEqual([...spawn.env.unsets!].sort(), ALL_ROUTE_VARS);

  repointDaemonGlobals();
  const env = childEnvironment(spawn);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined,
    'the route fully decides the base URL, so its absence means delete, not inherit');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

test('a relay route sets its key and carries its base URL on exactly one field', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const config = connectionConfig('relay');
  const spawn = routeSpawnConfig('route-relay-field', resolveRunRoute(config), config);

  assert.deepEqual(spawn.route, { anthropicBaseUrl: RELAY_URL, connection: 'relay' });
  assert.deepEqual(spawn.env.sets, { ANTHROPIC_API_KEY: RELAY_KEY },
    'the base URL needs one source: production-attempt-identity reads config.env before the field');
  assert.deepEqual([...spawn.env.unsets!].sort(), ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);

  repointDaemonGlobals();
  const env = childEnvironment(spawn);
  assert.equal(env.ANTHROPIC_API_KEY, RELAY_KEY);
  assert.equal(env.ANTHROPIC_BASE_URL, RELAY_URL);
});

test('a bearer connection authenticates with ANTHROPIC_AUTH_TOKEN and deletes the inherited x-api-key', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const config = connectionConfig('bearer');
  repointDaemonGlobals();
  const env = childEnvironment(routeSpawnConfig('route-bearer', resolveRunRoute(config), config));

  assert.equal(env.ANTHROPIC_AUTH_TOKEN, BEARER_KEY);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, BEARER_URL);
});

test('an official-API key connection deletes the base URL the daemon left behind', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const config = connectionConfig('api');
  const spawn = routeSpawnConfig('route-api', resolveRunRoute(config), config);
  assert.equal(spawn.route.anthropicBaseUrl, undefined);
  assert.ok(spawn.env.unsets?.includes('ANTHROPIC_BASE_URL'));

  repointDaemonGlobals();
  const env = childEnvironment(spawn);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, API_KEY);
});

test('a named connection that is not configured is an error, never a fallback', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  assert.throws(() => resolveRunRoute(connectionConfig('missing')), /'missing' is not configured/);
});

/** Pass obsolete properties straight to production, not through a fixture that strips them. */
function retiredFieldsSpec(selection: EngineSelection, route: ClaudeRoute | undefined): EngineSpec {
  const retired = {
    profileName: 'retired-selection',
    extraEnv: { ANTHROPIC_API_KEY: 'retired-key', ANTHROPIC_BASE_URL: 'https://retired.example' },
    extraOption: { '--effort': 'low', '--thinking': 'low', '--retired-option': 'injected' },
    maxOutputTokens: 17,
  };
  const request = { ...runRequestFixture({ loadCortexRules: false }, selection), ...retired };
  return buildEngineSpec(request, { ...selection, ...retired }, { route });
}

test('retired selection fields cannot override route credentials or Claude thinking', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const selection = connectionConfig('relay', { thinking: 'high' });
  const spec = retiredFieldsSpec(selection, resolveRunRoute(selection));
  const launch = childLaunch(spec);

  assert.equal(spec.env.sets?.ANTHROPIC_API_KEY, RELAY_KEY);
  assert.equal(launch.env.ANTHROPIC_API_KEY, RELAY_KEY);
  assert.equal(launch.env.ANTHROPIC_BASE_URL, RELAY_URL);
  assert.equal(launch.env.CORTEX_PROFILE, undefined);
  assert.equal(launch.args[launch.args.indexOf('--effort') + 1], 'high');
  assert.ok(!launch.args.includes('--thinking'));
  assert.ok(!launch.args.includes('--retired-option'));
  assert.equal(spec.model.benchmarkMaxOutputTokens, undefined);
});

test('retired extraEnv cannot restore credentials deleted by the subscription route', (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const spec = retiredFieldsSpec(FIXTURE_CONFIG, resolveRunRoute(FIXTURE_CONFIG));

  assert.deepEqual([...spec.env.unsets!].sort(), ALL_ROUTE_VARS);
  const launch = childLaunch(spec);
  assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(launch.env.ANTHROPIC_BASE_URL, undefined);
  assert.ok(!launch.args.includes('--effort'), 'null thinking must not fall back to extraOption');
});

// --- pool: a live session may only be reused when its child took the same route ---

const POOL_ROUTE_URL = 'https://pool-relay.invalid';
const POOL_SECRET = 'sk-ant-oat01-pool-fixture-secret';
const poolSpawner = (() => ({ process: stubBackendChild() })) as any;

/** A pooled spawn whose route came out of the real connection resolver, so the pool sees what a
 *  connection switch actually produces rather than a hand-written approximation of it. */
function pooledRouteSpawn(
  key: string,
  route: ClaudeRoute | undefined,
  config: EngineSelection = FIXTURE_CONFIG,
): EngineSpec {
  return specFromFixture({
    channel: key, sessionKey: key, sessionId: `${key}-session`, loadCortexRules: false,
    processSpawner: poolSpawner,
  }, config, route);
}

function pooledRouteConfig(
  key: string,
  overrides: EngineSpecFixtureInput,
): EngineSpec {
  return engineSpecFixture({
    sessionId: key, sessionKey: key, resume: false, cwd: DATA_DIR,
    processSpawner: poolSpawner, ...overrides,
  });
}

test('the pooled route identity fingerprints a credential instead of keeping it', () => {
  const route = { anthropicBaseUrl: POOL_ROUTE_URL, routeEnv: { ANTHROPIC_API_KEY: POOL_SECRET } };
  const identity = claudeRouteIdentity(route);

  assert.ok(!identity.includes(POOL_SECRET),
    'a pooled session outlives its turn, so its comparison value may never carry the credential');
  assert.ok(identity.includes(POOL_ROUTE_URL),
    'the endpoint is not a secret and stays readable for a pool mismatch');
  assert.equal(identity, claudeRouteIdentity({ ...route }),
    'the same route must always produce the same identity');
  assert.notEqual(identity, claudeRouteIdentity({
    ...route, routeEnv: { ANTHROPIC_API_KEY: `${POOL_SECRET}-rotated` },
  }), 'rotating the credential must change the identity');
});

test('a set, an inherited and a deleted credential are three different routes', () => {
  const set = claudeRouteIdentity({ routeEnv: { ANTHROPIC_API_KEY: POOL_SECRET } });
  const inherited = claudeRouteIdentity({});
  const deleted = claudeRouteIdentity({ unsetEnv: ['ANTHROPIC_API_KEY'] });

  assert.equal(new Set([set, inherited, deleted]).size, 3,
    'inheriting the daemon key and deleting it leave the child with different credentials');
  assert.equal(claudeRouteIdentity({
    routeEnv: { ANTHROPIC_API_KEY: POOL_SECRET }, unsetEnv: ['ANTHROPIC_API_KEY'],
  }), deleted, 'unsetEnv runs after routeEnv, exactly as buildClaudeEnv applies them');
  assert.notEqual(claudeRouteIdentity({ unsetEnv: ['ANTHROPIC_BASE_URL'] }), inherited,
    'a direct route deletes the base URL the daemon left behind — that is another endpoint');
});

test('a connection switch on one channel cannot reuse the session started on the old route', async (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const adapter = new ClaudeAdapter();
  const key = 'route-pool-switch';
  const relay = connectionConfig('relay');

  claudePool(adapter).open(pooledRouteSpawn(key, resolveRunRoute(FIXTURE_CONFIG), FIXTURE_CONFIG));
  const first = claudePool(adapter).getPooledSession(key);
  claudePool(adapter).open(pooledRouteSpawn(key, resolveRunRoute(relay), relay));

  assert.ok(first);
  assert.notEqual(claudePool(adapter).getPooledSession(key), first,
    'the pooled process was launched on the subscription with no key — it cannot serve the relay');
  await claudePool(adapter).close(key);
});

test('an unchanged connection route still reuses the pooled session', async (t) => {
  t.onTestFinished(pinRouteEnvironment());
  const adapter = new ClaudeAdapter();
  const key = 'route-pool-stable';
  const relay = connectionConfig('relay');

  claudePool(adapter).open(pooledRouteSpawn(key, resolveRunRoute(relay), relay));
  const first = claudePool(adapter).getPooledSession(key);
  claudePool(adapter).open(pooledRouteSpawn(key, resolveRunRoute(relay), relay));

  assert.ok(first);
  assert.equal(claudePool(adapter).getPooledSession(key), first,
    'a re-resolved identical route must compare by value, or the pool stops pooling');
  await claudePool(adapter).close(key);
});

test('the pool separates two routes that differ only by credential', async () => {
  const adapter = new ClaudeAdapter();
  const key = 'route-pool-credential';
  const endpoint = { anthropicBaseUrl: POOL_ROUTE_URL };

  claudePool(adapter).open(pooledRouteConfig(key, { ...endpoint, env: { ANTHROPIC_API_KEY: `${POOL_SECRET}-a` } }));
  const first = claudePool(adapter).getPooledSession(key);
  claudePool(adapter).open(pooledRouteConfig(key, { ...endpoint, env: { ANTHROPIC_API_KEY: `${POOL_SECRET}-b` } }));

  assert.ok(first);
  assert.notEqual(claudePool(adapter).getPooledSession(key), first,
    'one endpoint reached with another account is another route');
  await claudePool(adapter).close(key);
});
