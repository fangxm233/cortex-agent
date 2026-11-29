import { test, beforeEach, afterAll, onTestFinished, vi } from 'vitest';
import assert from 'node:assert/strict';

const hookBus = vi.hoisted(() => ({
  emitCortexEvent: vi.fn(),
}));

vi.mock('@core/hook-bus.js', () => ({
  emitCortexEvent: hookBus.emitCortexEvent,
}));
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import {
  getClientListenerAddress,
  getOnlineDevices,
  isDeviceOnline,
  sendCommand,
  sendControlMessage,
  startClientManager,
  stopClientManager,
  waitForDevice,
} from '../src/domain/remote/client-manager.js';
import { _setReconnectWindowForTesting, RECONNECT_WINDOW_MS } from '../src/domain/remote/pending-commands.js';
import {
  buildRemoteSpawnCommand,
  startRemoteClient,
  startAllRemoteClients,
  _setSshExecForTesting,
  _setMachineRegistryProviderForTesting,
  _setTunnelSupervisorForTesting,
  releaseUnregisteredDevices,
  _getRestartTimerCount,
  _testReset,
} from '../src/domain/remote/client-lifecycle.js';
import { requestStream } from '../src/domain/remote/reverse-stream.js';
import { _testSetRegistry } from '../src/domain/remote/machine-registry.js';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { STORE_DIR } from '../src/core/paths.js';

// The WS server now enforces a bearer token on the upgrade handshake. Set one for the
// whole test file; clients must send it via the `x-cortex-token` header.
const WS_TOKEN = 'test-ws-token';
process.env.CORTEX_CLIENT_TOKEN = WS_TOKEN;
const authHeaders = { 'x-cortex-token': WS_TOKEN };

// Allocate an ephemeral port by listening on 0 once, capturing the port, then closing.
async function findEphemeralPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = new WebSocketServer({ port: 0 });
    probe.on('listening', () => {
      const addr = probe.address();
      if (typeof addr === 'object' && addr) {
        const port = addr.port;
        probe.close(() => resolve(port));
      } else {
        reject(new Error('WebSocketServer address() did not return an object'));
      }
    });
    probe.on('error', reject);
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

async function connectDevice(port: number, device: string, inflight?: string[]): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', device, platform: 'linux', capabilities: [], ...(inflight ? { inflight } : {}) }));
  await waitFor(() => isDeviceOnline(device));
  return ws;
}

function launchedPid(device: string): number | undefined {
  try { return JSON.parse(readFileSync(join(STORE_DIR, 'client-pids.json'), 'utf8'))[device]; } catch { return undefined; }
}

beforeEach(() => {
  const names = ['host-contract', 'mock-device-1', 'mock-device-2', 'event-device',
    'failure-device', 'shutdown-device', 'adopted', 'managed-service', 'flaky', 'silent',
    'local', 'worker', 'custom', 'direct'];
  _testSetRegistry(Object.fromEntries(names.map(name => [name, { cortexPath: '/home/test', gpuCount: 0 }])));
  hookBus.emitCortexEvent.mockReset();
  hookBus.emitCortexEvent.mockResolvedValue([]);
});

// A single test-suite-wide cleanup guard: if any test leaks a started server we stop it here.
afterAll(() => {
  try { stopClientManager(); } catch {}
});

async function listenOnHost(host?: string): Promise<AddressInfo> {
  startClientManager(await findEphemeralPort(), host);
  await waitFor(() => !!getClientListenerAddress());
  return getClientListenerAddress()!;
}

test.each([undefined, '127.0.0.1', '0.0.0.0'])('actual client listener honors host %s without changing authentication', async host => {
  onTestFinished(() => stopClientManager());
  const address = await listenOnHost(host);
  if (host) assert.equal(address.address, host);
  else assert.ok(['::', '0.0.0.0'].includes(address.address));
  const ws = await connectDevice(address.port, 'host-contract');
  ws.close();
  await waitFor(() => !isDeviceOnline('host-contract'));
});

test('an explicitly selected LAN interface remains available for direct clients', async t => {
  const lan = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal);
  if (!lan) { t.skip(); return; }
  onTestFinished(() => stopClientManager());
  const address = await listenOnHost(lan.address);
  assert.equal(address.address, lan.address);
  const ws = new WebSocket(`ws://${lan.address}:${address.port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.close();
});

test('Windows native answers persist through cold/recovery dotenv loading to the actual client listener', async () => {
  const { parseInitAnswersJson, getResolvedPaths, writeInitConfigs } = await import('../src/entry/init.js');
  const { loadRuntimeDotenv } = await import('../src/core/runtime-env.js');
  // The native shell_wiring test emits this credential-free document for cross-language verification.
  const fixture = process.env.CORTEX_TEST_WINDOWS_INIT_ANSWERS;
  const raw = fixture ? readFileSync(fixture, 'utf8') : JSON.stringify({ lang: 'en', machineName: 'workbench',
    backends: ['pi'], platforms: [], installService: false, localUi: { enabled: true, port: 3004 },
    localClient: { enabled: true }, clientListenHost: '127.0.0.1' });
  const answers = parseInitAnswersJson(raw);
  const paths = getResolvedPaths(mkdtempSync(join(tmpdir(), 'client-host-listener-')));
  mkdirSync(paths.CONFIG_DIR, { recursive: true });
  mkdirSync(paths.STORE_DIR, { recursive: true });
  writeInitConfigs(paths, answers, false);
  onTestFinished(() => stopClientManager());
  for (const phase of ['cold', 'recovery']) {
    const env: NodeJS.ProcessEnv = {};
    loadRuntimeDotenv(join(paths.CONFIG_DIR, '.env'), env);
    assert.equal(env.CORTEX_CLIENT_HOST, '127.0.0.1', phase);
    const address = await listenOnHost(env.CORTEX_CLIENT_HOST);
    assert.equal(address.address, '127.0.0.1', phase);
    await stopClientManager();
  }
});

test('the persisted host reaches only the legacy client listener, after runtime dotenv loading', () => {
  const app = readFileSync(new URL('../src/entry/app.ts', import.meta.url), 'utf8');
  const wiring = readFileSync(new URL('../src/entry/main-http-wiring.ts', import.meta.url), 'utf8');
  assert.ok(wiring.includes('if (legacyPort) startClientManager(legacyPort, env.CORTEX_CLIENT_HOST);'));
  assert.ok(app.indexOf('loadRuntimeDotenv(path.join(CONFIG_DIR') < app.indexOf('startClientHub(main)'));
  assert.equal(`${app}${wiring}`.match(/\.CORTEX_CLIENT_HOST/g)?.length, 1);
});

test('sendCommand rejects immediately with "not online" for unknown device', async () => {
  await assert.rejects(
    () => sendCommand('device-does-not-exist', { action: 'bash', params: { cmd: 'echo hi' } }),
    /not online/,
  );
});

test('start + hello handshake populates devices; stopClientManager tears everything down', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  // Connect a fake client and send a hello frame.
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(JSON.stringify({ type: 'hello', device: 'mock-device-1', platform: 'linux', capabilities: ['bash'] }));
  await waitFor(() => isDeviceOnline('mock-device-1'));

  const online = getOnlineDevices();
  assert.equal(online.length, 1);
  assert.equal(online[0].device, 'mock-device-1');
  assert.equal(online[0].platform, 'linux');
  assert.deepEqual(online[0].capabilities, ['bash']);
  assert.ok(online[0].connectedAt instanceof Date);
  assert.ok(online[0].lastHeartbeat instanceof Date);

  ws.close();
  await waitFor(() => !isDeviceOnline('mock-device-1'));
});

test('client lifecycle emits connected and disconnected matcher payloads', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(JSON.stringify({ type: 'hello', device: 'event-device', platform: 'linux', capabilities: [] }));
  await waitFor(() => isDeviceOnline('event-device'));
  assert.deepEqual(hookBus.emitCortexEvent.mock.calls[0], [
    'cortex:client.connected',
    { device: 'event-device' },
  ]);

  ws.close(1000, 'test complete');
  await waitFor(() => !isDeviceOnline('event-device'));
  await waitFor(() => hookBus.emitCortexEvent.mock.calls.length === 2);
  assert.deepEqual(hookBus.emitCortexEvent.mock.calls[1], [
    'cortex:client.disconnected',
    { device: 'event-device', reason: 'test complete' },
  ]);
});

test('failing client hooks do not change connection lifecycle outcomes', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());
  hookBus.emitCortexEvent.mockRejectedValue(new Error('hook failed'));

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(JSON.stringify({ type: 'hello', device: 'failure-device', platform: 'linux', capabilities: [] }));
  await waitFor(() => isDeviceOnline('failure-device'));
  ws.close(1000, 'finished');
  await waitFor(() => !isDeviceOnline('failure-device'));

  assert.deepEqual(hookBus.emitCortexEvent.mock.calls.map(([event]) => event), [
    'cortex:client.connected',
    'cortex:client.disconnected',
  ]);
});

test('manager shutdown emits a failing disconnected hook without changing teardown', async () => {
  const port = await findEphemeralPort();
  startClientManager(port);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', device: 'shutdown-device', platform: 'linux', capabilities: [] }));
  await waitFor(() => isDeviceOnline('shutdown-device'));
  hookBus.emitCortexEvent.mockClear();
  hookBus.emitCortexEvent.mockRejectedValueOnce(new Error('hook failed'));

  assert.doesNotThrow(() => stopClientManager());

  assert.equal(isDeviceOnline('shutdown-device'), false);
  assert.deepEqual(hookBus.emitCortexEvent.mock.calls, [[
    'cortex:client.disconnected',
    { device: 'shutdown-device', reason: 'Server shutting down' },
  ]]);
});

// --- Regression: WMI Win32_Process.Create cannot resolve npm-installed `.cmd` shims
//     via PATH, so the Windows spawn command must wrap with `cmd.exe /c`.
//     Without the wrapper, WMI returns ReturnValue=9 (Path Not Found) and an empty
//     ProcessId, which serializes to "" over SSH and the server logs
//     `Failed to parse PID for <device>: ""`. Observed live on desk 2026-05-14 → 17.
// --- WS upgrade auth: the server rejects connections without a valid bearer token ---

test('WS handshake rejects a connection with no x-cortex-token header', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  const ws = new WebSocket(`ws://127.0.0.1:${port}`); // no auth header
  const outcome = await new Promise<'open' | 'rejected'>((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('error', () => resolve('rejected'));
    ws.once('unexpected-response', () => resolve('rejected'));
  });
  assert.equal(outcome, 'rejected');
  assert.equal(isDeviceOnline('should-never-register'), false);
  try { ws.close(); } catch {}
});

test('WS handshake rejects a connection with a wrong token', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-cortex-token': 'wrong-token' } });
  const outcome = await new Promise<'open' | 'rejected'>((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('error', () => resolve('rejected'));
    ws.once('unexpected-response', () => resolve('rejected'));
  });
  assert.equal(outcome, 'rejected');
  try { ws.close(); } catch {}
});

// --- Remote spawn injects the client token so SSH-launched clients can authenticate ---

test('buildRemoteSpawnCommand injects token and managed URL on Linux remotes', () => {
  const cmd = buildRemoteSpawnCommand(
    { cortexPath: '/home/x', gpuCount: 0, ssh: 'user@host' },
    'sektok123',
    'ws://127.0.0.1:13002',
  );
  assert.match(cmd, /CORTEX_CLIENT_TOKEN='sektok123'/);
  assert.match(cmd, /CORTEX_SERVER_URL='ws:\/\/127\.0\.0\.1:13002'/);
  assert.match(cmd, /nohup node "\$HOME\/\.cortex\/client\/current\/client\.mjs"/);
  assert.match(cmd, /echo \$!/);
});

test('buildRemoteSpawnCommand injects token and managed URL on Windows remotes', () => {
  const cmd = buildRemoteSpawnCommand(
    { cortexPath: 'D:\\x', gpuCount: 0, ssh: 'user@host', win: true },
    'sektok123',
    'ws://127.0.0.1:13002',
  );
  assert.match(cmd, /set CORTEX_CLIENT_TOKEN=sektok123&&/);
  assert.match(cmd, /set CORTEX_SERVER_URL=ws:\/\/127\.0\.0\.1:13002&&/);
  assert.match(cmd, /cmd\.exe \/c/);
  assert.match(cmd, /client\.mjs/);
});

test('buildRemoteSpawnCommand omits managed env when none is provided (back-compat)', () => {
  const cmd = buildRemoteSpawnCommand({ cortexPath: '/home/x', gpuCount: 0, ssh: 'user@host' });
  assert.doesNotMatch(cmd, /CORTEX_CLIENT_TOKEN|CORTEX_SERVER_URL/);
  assert.match(cmd, /^nohup node/);
});

test('buildRemoteSpawnCommand wraps the Windows launch with cmd.exe /c', () => {
  const cmd = buildRemoteSpawnCommand({ cortexPath: 'D:\\x', gpuCount: 0, ssh: 'user@host', win: true });
  // Must include the cmd.exe wrapper so cmd resolves node and expands %USERPROFILE%.
  assert.match(cmd, /cmd\.exe \/c node/);
  // Must still be a PowerShell WMI Win32_Process.Create call (server-side parser
  // expects the ProcessId on stdout).
  assert.match(cmd, /Invoke-WmiMethod -Class Win32_Process -Name Create/);
  assert.match(cmd, /\.ProcessId/);
});

// --- Configurable launch command (machines.json `clientCommand`) ---
// nvm/custom-PATH machines can't rely on a bare `cortex-client` over a non-login
// SSH shell. `clientCommand` overrides the launched command (e.g. `bash -lc cortex-client`
// loads the login profile so nvm puts node + cortex-client on PATH) while keeping the
// nohup/echo-$! (Linux) and cmd.exe-wrap WMI (Windows) machinery + token injection intact.
test('buildRemoteSpawnCommand uses reg.clientCommand over the default on Linux', () => {
  const cmd = buildRemoteSpawnCommand({ cortexPath: '/home/nvidia', gpuCount: 8, ssh: 'nvidia@gpu-host', clientCommand: 'bash -lc my-client' }, 'sektok123');
  assert.match(cmd, /CORTEX_CLIENT_TOKEN='sektok123'/);
  assert.match(cmd, /nohup bash -lc my-client > \/dev\/null 2>&1 & echo \$!/);
  assert.doesNotMatch(cmd, /client\.mjs/); // managed default must be replaced
});

test('buildRemoteSpawnCommand uses reg.clientCommand over the default on Windows', () => {
  const cmd = buildRemoteSpawnCommand({ cortexPath: 'D:\\x', gpuCount: 0, ssh: 'user@host', win: true, clientCommand: 'my-cortex-client' }, 'sektok123');
  assert.match(cmd, /cmd\.exe \/c set CORTEX_CLIENT_TOKEN=sektok123&&my-cortex-client/);
  assert.match(cmd, /Invoke-WmiMethod -Class Win32_Process -Name Create/);
});

test('buildRemoteSpawnCommand falls back to the managed default when clientCommand is blank', () => {
  const cmd = buildRemoteSpawnCommand({ cortexPath: '/home/x', gpuCount: 0, ssh: 'user@host', clientCommand: '   ' });
  assert.match(cmd, /^nohup node "\$HOME\/\.cortex\/client\/current\/client\.mjs" > \/dev\/null/);
});

// --- Regression: when SSH spawn returns an unparseable PID (the live failure mode
//     on desk), `startRemoteClient` previously only logged a WARN and returned —
//     no retry was scheduled. Combined with the WMI bug above, this caused desk to
//     stay silently offline for 3 days. Fix: always schedule a retry on spawn failure.
test('an already-online SSH-routed client still adopts its managed tunnel', async (t) => {
  const port = await findEphemeralPort();
  const ensure = vi.fn().mockResolvedValue(undefined);
  _setTunnelSupervisorForTesting({ ensure, stopAll: vi.fn().mockResolvedValue(undefined), resume: vi.fn(), release: vi.fn() });
  _setMachineRegistryProviderForTesting(() => ({
    adopted: {
      cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker',
      clientConnection: 'ssh-reverse', clientReversePort: 13002,
    },
  }));
  const ssh = vi.fn(async () => '9999');
  _setSshExecForTesting(ssh);
  startClientManager(port);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', device: 'adopted', platform: 'linux', capabilities: [] }));
  await waitFor(() => isDeviceOnline('adopted'));
  t.onTestFinished(async () => {
    try { ws.close(); } catch {}
    await stopClientManager();
    _testReset();
  });

  await startRemoteClient('adopted');

  assert.equal(ensure.mock.calls.length, 1);
  assert.equal(ssh.mock.calls.length, 0);
});

test('SSH-routed startup does not spawn a duplicate when the client connects while the tunnel starts', async (t) => {
  const port = await findEphemeralPort();
  let ws: WebSocket | null = null;
  const ensure = vi.fn(async () => {
    ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', resolve);
      ws!.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'hello', device: 'managed-service', platform: 'linux', capabilities: [] }));
    await waitFor(() => isDeviceOnline('managed-service'));
  });
  _setTunnelSupervisorForTesting({ ensure, stopAll: vi.fn().mockResolvedValue(undefined), resume: vi.fn(), release: vi.fn() });
  _setMachineRegistryProviderForTesting(() => ({
    'managed-service': {
      cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker',
      clientConnection: 'ssh-reverse',
    },
  }));
  const ssh = vi.fn(async () => '9999');
  _setSshExecForTesting(ssh);
  startClientManager(port);
  t.onTestFinished(async () => {
    try { ws?.close(); } catch {}
    await stopClientManager();
    _testReset();
  });

  await startRemoteClient('managed-service');

  assert.equal(ssh.mock.calls.length, 0);
  assert.equal(launchedPid('managed-service'), undefined);
});

test('SSH-routed client waits for its tunnel and launches with the loopback URL', async (t) => {
  const port = await findEphemeralPort();
  const ensure = vi.fn().mockResolvedValue(undefined);
  const stopAll = vi.fn().mockResolvedValue(undefined);
  _setTunnelSupervisorForTesting({ ensure, stopAll, resume: vi.fn(), release: vi.fn() });
  _setMachineRegistryProviderForTesting(() => ({
    worker: {
      cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker',
      clientConnection: 'ssh-reverse', clientReversePort: 13002,
    },
  }));
  const ssh = vi.fn(async (_host: string, command: string) => {
    if (command.includes('kill -0')) return 'dead';
    return '4321';
  });
  _setSshExecForTesting(ssh);
  startClientManager(port);
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });

  await startRemoteClient('worker');

  const spec = ensure.mock.calls[0][0];
  assert.deepEqual(
    { device: spec.device, host: spec.host, remotePort: spec.remotePort, serverPort: spec.serverPort },
    { device: 'worker', host: 'user@worker', remotePort: 13002, serverPort: port },
  );
  const launch = ssh.mock.calls.find(([, command]) => command.includes('nohup'))?.[1] ?? '';
  assert.match(launch, /CORTEX_SERVER_URL='ws:\/\/127\.0\.0\.1:13002'/);
  assert.equal(launchedPid('worker'), 4321);
});

test('a POSIX SSH-routed client marks its tunnel session so a stale one can be evicted', async (t) => {
  const port = await findEphemeralPort();
  const ensure = vi.fn().mockResolvedValue(undefined);
  _setTunnelSupervisorForTesting({ ensure, stopAll: vi.fn().mockResolvedValue(undefined), resume: vi.fn(), release: vi.fn() });
  _setMachineRegistryProviderForTesting(() => ({
    worker: {
      cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker',
      clientConnection: 'ssh-reverse', clientReversePort: 13004,
    },
  }));
  _setSshExecForTesting(vi.fn(async (_host: string, command: string) => (
    command.includes('kill -0') ? 'dead' : '4321'
  )));
  startClientManager(port);
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });

  await startRemoteClient('worker');

  const spec = ensure.mock.calls[0][0];
  // The marker has to survive in the remote process's own argv for pgrep to find it later.
  assert.match(spec.markerCommand, /# cortex-tunnel-13004'$/);
  // Without a pty nothing SIGHUPs the session, so the marker has to watch its sshd parent itself
  // or it is reparented to init and leaks one process per tunnel restart.
  assert.match(spec.markerCommand, /P=\$PPID; while kill -0 \$P 2>\/dev\/null; do sleep 30; done/);
  // `$PPID` must reach the remote shell unexpanded, so the command cannot be double-quoted.
  assert.ok(!spec.markerCommand.includes('"'));
  // Killing the marker's parent is the point: the marker itself does not hold the listener.
  assert.match(spec.freeRemotePortCommand, /pgrep -f "cortex\[-\]tunnel-13004"/);
  assert.match(spec.freeRemotePortCommand, /case "\$\(cat \/proc\/\$pp\/comm 2>\/dev\/null\)" in sshd\*\) kill "\$pp";; esac/);
  // A pattern that matched the eviction command's own shell would make it kill its own session.
  assert.ok(!new RegExp('cortex[-]tunnel-13004').test(spec.freeRemotePortCommand));
  // Windows keeps its own eviction path and must not grow a POSIX marker.
  assert.equal(spec.freeRemotePortCommand.includes('powershell'), false);
});

test('a Windows SSH-routed client asks the tunnel to free its remote port first', async (t) => {
  const port = await findEphemeralPort();
  const ensure = vi.fn().mockResolvedValue(undefined);
  _setTunnelSupervisorForTesting({ ensure, stopAll: vi.fn().mockResolvedValue(undefined), resume: vi.fn(), release: vi.fn() });
  _setMachineRegistryProviderForTesting(() => ({
    worker: {
      cortexPath: 'C:\\Users\\worker', gpuCount: 0, win: true, ssh: 'user@worker',
      clientConnection: 'ssh-reverse', clientReversePort: 13002,
    },
  }));
  _setSshExecForTesting(vi.fn(async (_host: string, command: string) => (
    command.includes('tasklist') ? '' : '4321'
  )));
  startClientManager(port);
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });

  await startRemoteClient('worker');

  // Windows OpenSSH orphans the forward listener, so the tunnel must evict it before binding.
  const spec = ensure.mock.calls[0][0];
  assert.match(spec.freeRemotePortCommand, /Get-NetTCPConnection -State Listen -LocalPort 13002/);
  assert.match(spec.freeRemotePortCommand, /Stop-Process -Id \$_\.OwningProcess -Force/);
  // Get-NetTCPConnection reports one row per endpoint however many sockets are bound to it, so a
  // single pass would evict one duplicate listener and leave the rest.
  assert.match(spec.freeRemotePortCommand, /for \(\$i = 0; \$i -lt 8; \$i\+\+\)/);
  assert.match(spec.freeRemotePortCommand, /if \(-not \$t\) \{ break \}/);
  // Whatever else may hold that port must survive: only sshd is ours to kill.
  assert.match(spec.freeRemotePortCommand, /\.ProcessName -eq 'sshd'/);
  // cmd.exe cannot run the POSIX marker, and Windows can already find the listener by port.
  assert.equal(spec.markerCommand, undefined);
});

test('startAllRemoteClients keeps recovery armed until a launched client connects', async (t) => {
  t.onTestFinished(() => _testReset());
  _setMachineRegistryProviderForTesting(() => ({
    worker: { cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker' },
  }));
  _setSshExecForTesting(async () => '4321');

  await startAllRemoteClients();

  assert.equal(launchedPid('worker'), 4321);
  assert.equal(_getRestartTimerCount(), 1, 'expected recovery while the launched client has not said hello');
});

test('startRemoteClient schedules a retry when remote returns empty PID', async (t) => {
  t.onTestFinished(() => _testReset());

  // Fake registry with one Windows device.
  _setMachineRegistryProviderForTesting(() => ({
    'fake-win': { cortexPath: 'D:\\x', gpuCount: 0, ssh: 'user@fake', win: true },
  }));
  // Fake sshExec that always returns empty (mimics WMI Path-Not-Found case).
  _setSshExecForTesting(async () => '');

  assert.equal(_getRestartTimerCount(), 0);
  await startRemoteClient('fake-win');
  assert.equal(_getRestartTimerCount(), 1, 'expected one pending restart timer after failed spawn');
});

test('startRemoteClient schedules a retry when SSH itself throws', async (t) => {
  t.onTestFinished(() => _testReset());

  _setMachineRegistryProviderForTesting(() => ({
    'fake-linux': { cortexPath: '/home/x', gpuCount: 0, ssh: 'user@fake' },
  }));
  _setSshExecForTesting(async () => { throw new Error('SSH error: Connection refused'); });

  assert.equal(_getRestartTimerCount(), 0);
  await startRemoteClient('fake-linux');
  assert.equal(_getRestartTimerCount(), 1, 'expected retry timer when SSH fails outright');
});

test('a device dropped from the registry loses its tunnel and its pending restart', async (t) => {
  const port = await findEphemeralPort();
  const release = vi.fn().mockResolvedValue(undefined);
  _setTunnelSupervisorForTesting({
    ensure: vi.fn().mockResolvedValue(undefined), stopAll: vi.fn().mockResolvedValue(undefined), resume: vi.fn(), release,
  });
  const route = { cortexPath: '/home/worker', gpuCount: 1, ssh: 'user@worker', clientConnection: 'ssh-reverse' as const };
  let registry: Record<string, typeof route> = { retired: route, kept: route };
  _setMachineRegistryProviderForTesting(() => registry);
  _setSshExecForTesting(async () => { throw new Error('SSH error: host unreachable'); });
  startClientManager(port);
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });
  await startRemoteClient('retired');
  await startRemoteClient('kept');
  assert.equal(_getRestartTimerCount(), 2);

  registry = { kept: route };
  await releaseUnregisteredDevices();

  assert.deepEqual(release.mock.calls, [['retired']]);
  assert.equal(_getRestartTimerCount(), 1, 'the remaining device keeps its recovery');
});

test('sendCommand rejects pending commands when stopClientManager is called mid-flight', async (t) => {
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', device: 'mock-device-2', platform: 'linux', capabilities: [] }));
  await waitFor(() => isDeviceOnline('mock-device-2'));

  // Issue a command that will never get a response (the fake client doesn't reply to `command` frames).
  const pending = sendCommand('mock-device-2', { action: 'bash', params: { cmd: 'sleep 9999' }, timeout: 60_000 });
  // Swallow the expected rejection so Node doesn't flag it as unhandled.
  const rejection = pending.catch((err: Error) => err);

  // Yield once so the send goes through before we stop.
  await new Promise((r) => setImmediate(r));

  stopClientManager();
  const err = await rejection;
  assert.ok(err instanceof Error);
  assert.match(err.message, /shutting down|disconnected|not online/);

  try { ws.close(); } catch {}
});

// --- Every path that notices a device is gone takes it offline the same way: reverse streams fail
//     now, in-flight commands once the reconnect window passes (cut to zero here), and recovery is
//     armed.
const SEND_PATHS: Array<[string, (device: string) => Promise<unknown>]> = [
  ['sendCommand', (device) => sendCommand(device, { action: 'bash', params: { cmd: 'true' } })],
  ['sendControlMessage', async (device) => sendControlMessage(device, { type: 'open-stream', streamId: 's', host: '127.0.0.1', port: 8080 })],
];

for (const [label, send] of SEND_PATHS) {
  test(`${label} that finds the socket no longer open takes the device offline like a disconnect`, async (t) => {
    const port = await findEphemeralPort();
    _setMachineRegistryProviderForTesting(() => ({ flaky: { cortexPath: '/home/x', gpuCount: 0, ssh: 'user@flaky' } }));
    _setReconnectWindowForTesting(0);
    startClientManager(port);
    const ws = await connectDevice(port, 'flaky');
    t.onTestFinished(async () => {
      try { ws.close(); } catch {}
      await stopClientManager();
      _testReset();
      _setReconnectWindowForTesting(null);
    });

    const inFlight = sendCommand('flaky', { action: 'bash', params: { cmd: 'sleep 9999' }, timeout: 60_000 })
      .then(() => null, (err: Error) => err);
    const stream = requestStream('flaky', '127.0.0.1', 80).socket.then(() => null, (err: Error) => err);
    const readyState = vi.spyOn(WebSocket.prototype, 'readyState', 'get').mockReturnValue(WebSocket.CLOSING);
    try {
      await assert.rejects(() => send('flaky'), /not open/);
    } finally {
      readyState.mockRestore();
    }

    assert.equal(isDeviceOnline('flaky'), false);
    assert.match((await inFlight)?.message ?? '', /disconnected/);
    assert.match((await stream)?.message ?? '', /disconnected/);
    assert.equal(_getRestartTimerCount(), 1, 'expected recovery to be armed');
    assert.deepEqual(hookBus.emitCortexEvent.mock.calls.at(-1), [
      'cortex:client.disconnected',
      { device: 'flaky', reason: 'WebSocket is not open' },
    ]);
  });
}

test('a heartbeat timeout also cancels the device\'s pending reverse streams', async (t) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const port = await findEphemeralPort();
  _setMachineRegistryProviderForTesting(() => ({ silent: { cortexPath: '/home/x', gpuCount: 0, ssh: 'user@silent' } }));
  _setReconnectWindowForTesting(0);
  startClientManager(port);
  const ws = await connectDevice(port, 'silent');
  t.onTestFinished(async () => {
    try { ws.close(); } catch {}
    await stopClientManager();
    _testReset();
    vi.useRealTimers();
    _setReconnectWindowForTesting(null);
  });

  const inFlight = sendCommand('silent', { action: 'bash', params: { cmd: 'sleep 9999' }, timeout: 60_000 })
    .then(() => null, (err: Error) => err);
  const stream = requestStream('silent', '127.0.0.1', 80).socket.then(() => null, (err: Error) => err);
  vi.advanceTimersByTime(20_000);

  assert.equal(isDeviceOnline('silent'), false);
  assert.match((await inFlight)?.message ?? '', /disconnected/);
  assert.match((await stream)?.message ?? '', /disconnected/);
  assert.equal(_getRestartTimerCount(), 1, 'expected recovery to be armed');
});

// --- A dropped device gets a reconnect window: commands it still runs settle after it returns,
//     and a new command waits for it instead of failing at once.

async function startWithFlakyDevice(t: { onTestFinished: (fn: () => unknown) => void }): Promise<{ port: number; ws: WebSocket }> {
  const port = await findEphemeralPort();
  _setMachineRegistryProviderForTesting(() => ({ flaky: { cortexPath: '/home/x', gpuCount: 0, ssh: 'user@flaky' } }));
  startClientManager(port);
  const ws = await connectDevice(port, 'flaky');
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); _setReconnectWindowForTesting(null); });
  return { port, ws };
}

function nextCommandId(ws: WebSocket): Promise<string> {
  return new Promise((resolve) => ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'command') resolve(frame.commandId);
  }));
}

async function dropAndCommand(ws: WebSocket): Promise<{ id: string; outcome: Promise<unknown> }> {
  const id = nextCommandId(ws);
  const outcome = sendCommand('flaky', { action: 'bash', params: { command: 'true' }, timeout: 60_000 });
  const commandId = await id;
  ws.close();
  await waitFor(() => !isDeviceOnline('flaky'));
  return { id: commandId, outcome };
}

test('an in-flight command settles after a reconnect when the client still holds it', async (t) => {
  const { port, ws } = await startWithFlakyDevice(t);
  const { id, outcome } = await dropAndCommand(ws);

  const back = await connectDevice(port, 'flaky', [id]);
  back.send(JSON.stringify({ type: 'result', commandId: id, success: true, data: { stdout: 'carried' } }));

  assert.deepEqual(await outcome, { stdout: 'carried' });
  back.close();
});

test('a reconnecting client that no longer holds the command fails it at once', async (t) => {
  const { port, ws } = await startWithFlakyDevice(t);
  const { outcome } = await dropAndCommand(ws);
  const failure = outcome.then(() => null, (err: Error) => err);

  const back = await connectDevice(port, 'flaky', []);

  assert.match((await failure)?.message ?? '', /disconnected and the command's result was lost/);
  back.close();
});

test('an in-flight command fails once the reconnect window passes without the device', async (t) => {
  _setReconnectWindowForTesting(50);
  const { port, ws } = await startWithFlakyDevice(t);
  const { outcome } = await dropAndCommand(ws);

  await assert.rejects(outcome, /disconnected/);
});

test('waitForDevice holds a call until a dropped device returns, and fails fast once its window is over', async (t) => {
  const { port, ws } = await startWithFlakyDevice(t);
  ws.close();
  await waitFor(() => !isDeviceOnline('flaky'));

  const waiting = waitForDevice('flaky');
  const back = await connectDevice(port, 'flaky');
  assert.equal(await waiting, true);
  assert.equal(await waitForDevice('not-registered'), false);

  _setReconnectWindowForTesting(30);
  back.close();
  await waitFor(() => !isDeviceOnline('flaky'));
  await new Promise((resolve) => setTimeout(resolve, 40));
  const startedAt = Date.now();
  assert.equal(await waitForDevice('flaky'), false);
  assert.ok(Date.now() - startedAt < 20, 'a device past its window should fail without waiting');
  assert.equal(RECONNECT_WINDOW_MS, 60_000);
});

test('a hello frame reconciles the reported GPU count into the machine registry', async (t) => {
  const { CONFIG_DIR } = await import('../src/core/paths.js');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const registry = await import('../src/domain/remote/machine-registry.js');

  const machinesFile = path.join(CONFIG_DIR, 'machines.json');
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(machinesFile, JSON.stringify({ 'gpu-device': { cortexPath: '/home/x', gpuCount: 0 } }));
  registry.loadMachinesFromFile();

  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(() => stopClientManager());

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  ws.send(JSON.stringify({
    type: 'hello', device: 'gpu-device', platform: 'linux', capabilities: [], gpuCount: 3,
  }));
  await waitFor(() => registry.getMachineRegistry()['gpu-device']?.gpuCount === 3);

  const onDisk = JSON.parse(await fs.readFile(machinesFile, 'utf-8'));
  assert.equal(onDisk['gpu-device'].gpuCount, 3);

  ws.close();
  await waitFor(() => !isDeviceOnline('gpu-device'));
});

async function helloWithPid(url: string, device: string, pid: number): Promise<void> {
  const ws = new WebSocket(url, { headers: authHeaders });
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'hello', device, platform: 'linux', capabilities: [], pid }));
  await waitFor(() => isDeviceOnline(device));
  ws.close();
  await waitFor(() => !isDeviceOnline(device));
}

test('a same-machine hello re-points the PID record of a local-launch machine only', async (t) => {
  _setMachineRegistryProviderForTesting(() => ({
    local: { cortexPath: '/home/local', gpuCount: 0 },
    worker: { cortexPath: '/home/worker', gpuCount: 0, ssh: 'user@worker' },
    custom: { cortexPath: '/home/custom', gpuCount: 0, clientCommand: 'node /opt/client.mjs' },
  }));
  mkdirSync(STORE_DIR, { recursive: true });
  writeFileSync(join(STORE_DIR, 'client-pids.json'), JSON.stringify({ local: 1111, worker: 2222 }));
  const port = await findEphemeralPort();
  startClientManager(port);
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });

  // A client that updated itself reconnects from its successor process.
  await helloWithPid(`ws://127.0.0.1:${port}`, 'local', 4242);
  await helloWithPid(`ws://127.0.0.1:${port}`, 'worker', 5353);
  await helloWithPid(`ws://127.0.0.1:${port}`, 'custom', 6464);

  assert.equal(launchedPid('local'), 4242);
  assert.equal(launchedPid('worker'), 2222);
  assert.equal(launchedPid('custom'), undefined);
});

test('a hello from another machine never records its PID', async (t) => {
  const lan = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal);
  if (!lan) { t.skip(); return; }
  _setMachineRegistryProviderForTesting(() => ({ direct: { cortexPath: '/home/direct', gpuCount: 0 } }));
  mkdirSync(STORE_DIR, { recursive: true });
  writeFileSync(join(STORE_DIR, 'client-pids.json'), '{}');
  t.onTestFinished(async () => { await stopClientManager(); _testReset(); });
  const address = await listenOnHost(lan.address);

  await helloWithPid(`ws://${lan.address}:${address.port}`, 'direct', 7575);

  assert.equal(launchedPid('direct'), undefined);
});
