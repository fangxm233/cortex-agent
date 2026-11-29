import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import type { IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import type { Duplex } from 'stream';
import * as crypto from 'crypto';
import { applyReportedGpuCount, getMachineRegistry } from './machine-registry.js';
import { AUTH_HEADER, getClientToken, timingSafeEqualStr } from '@core/auth.js';
import { createLogger } from '@core/log.js';
import { claimStream, parseStreamId, cancelStreamsFor } from './reverse-stream.js';
import { emitCortexEvent } from '@core/hook-bus.js';
import { recordRemoteClientConnected, recordRemoteClientDisconnected } from '../telemetry/usage.js';
import type { ClientAction, ClientFrame, HelloFrame, ServerFrame, UpdateResultFrame } from './client-protocol.js';
import {
  getReconnectWindowMs,
  holdDeviceCommands,
  rejectAllCommands,
  resumeDeviceCommands,
  settleCommand,
  trackCommand,
  untrackCommand,
} from './pending-commands.js';

const log = createLogger('client-manager');

// --- Types ---

interface DeviceInfo {
  device: string;
  platform: string;
  capabilities: string[];
  connectedAt: Date;
  lastHeartbeat: Date;
  /** Client-reported bundle identity (hello). Null for clients outside the managed layout. */
  bundleHash: string | null;
  /** The client process's PID from hello; null for older clients. */
  pid: number | null;
  ws: WebSocket;
}

/** Client self-update wiring (set by client-hot-reload at boot). */
interface ClientUpdateHooks {
  /** A device said hello with its bundle hash — decide whether to push a bundle. */
  onHello: (device: string, bundleHash: string | null) => void;
  /** A device reported the outcome of an update install. */
  onUpdateResult: (device: string, result: { ok: boolean; hash?: string; error?: string }) => void;
}
let updateHooks: ClientUpdateHooks | null = null;
function setClientUpdateHooks(hooks: ClientUpdateHooks): void { updateHooks = hooks; }

/** Remote-client lifecycle wiring (set by client-lifecycle at load). */
interface HubLifecycleHooks {
  /** The hub is (re)starting to accept clients. */
  onStart: () => void;
  /** A device dropped off unexpectedly — bring its client back. */
  onDeviceGone: (device: string) => void;
  /** A device said hello: the PID it reported and whether it connected over loopback. */
  onHello?: (device: string, origin: { pid: number | null; loopback: boolean }) => void;
  /** The hub is shutting down: cancel recovery and tear down routes. */
  onStop: () => Promise<void>;
}
let lifecycleHooks: HubLifecycleHooks | null = null;
function setHubLifecycleHooks(hooks: HubLifecycleHooks): void { lifecycleHooks = hooks; }

interface CommandParams {
  action: ClientAction;
  params: Record<string, any>;
  timeout?: number;
}

// --- State ---

const devices = new Map<string, DeviceInfo>();
/** When each registered device was last seen dropping; absent ones count from the hub's start. */
const offlineSince = new Map<string, number>();
const onlineWaiters = new Map<string, Set<(online: boolean) => void>>();
let hubStartedAt = 0;
let wss: WebSocketServer | null = null;
let heartbeatCheckInterval: ReturnType<typeof setInterval> | null = null;
let clientManagerPort: number | null = null;
let standaloneListener: http.Server | null = null;

const SHUTDOWN_REASON = 'Server shutting down';
const HEARTBEAT_TIMEOUT_MS = 15_000; // 3 missed 5s heartbeats
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000; // 2 min for bash
const FILE_COMMAND_TIMEOUT_MS = 30_000; // 30s for file operations

function emitDisconnected(device: string, reason?: string): void {
  if (reason !== SHUTDOWN_REASON) recordRemoteClientDisconnected();
  const payload = reason ? { device, reason } : { device };
  void emitCortexEvent('cortex:client.disconnected', payload).catch(() => {});
}

/**
 * Take a device offline. Every path that notices a device is gone — socket close, heartbeat
 * timeout, a send that finds the socket no longer open — lands here, so recovery is always armed.
 * Reverse streams fail now; in-flight commands get the reconnect window, because they keep running
 * on the device and a client that comes back in time still delivers their results.
 */
function dropDevice(device: string, reason?: string): void {
  devices.delete(device);
  offlineSince.set(device, Date.now());
  log.info(`Device disconnected: ${device}${reason ? ` (${reason})` : ''}`);
  emitDisconnected(device, reason);
  const dropped = cancelStreamsFor(device);
  if (dropped > 0) log.info(`cancelled ${dropped} pending reverse stream(s) for ${device}`);
  holdDeviceCommands(device, new Error(`Device "${device}" disconnected${reason ? ` (${reason})` : ''}`));
  lifecycleHooks?.onDeviceGone(device);
}

function notifyOnline(device: string, online: boolean): void {
  for (const waiter of [...(onlineWaiters.get(device) ?? [])]) waiter(online);
  onlineWaiters.delete(device);
}

function inflightIds(msg: HelloFrame): string[] | undefined {
  return Array.isArray(msg.inflight) ? msg.inflight.filter((id) => typeof id === 'string') : undefined;
}

/** The device's control socket, or throws (taking the device offline if its socket is gone). */
function openSocket(device: string): WebSocket {
  const info = devices.get(device);
  if (!info) throw new Error(`Device "${device}" is not online`);
  if (info.ws.readyState !== WebSocket.OPEN) {
    dropDevice(device, 'WebSocket is not open');
    throw new Error(`Device "${device}" WebSocket is not open`);
  }
  return info.ws;
}

function isLoopbackAddress(address: string | undefined): boolean {
  return !!address && (address === '::1' || /^(::ffff:)?127\./.test(address));
}

function helloPid(msg: HelloFrame): number | null {
  return typeof msg.pid === 'number' && Number.isInteger(msg.pid) && msg.pid > 0 ? msg.pid : null;
}

/**
 * A hello for a device that already holds a socket. The same client process opens a new socket
 * only after its old one closed, so a matching PID proves the old socket dead even when this side
 * has not noticed yet: it is retired, and the device's commands carry over through the hello. Any
 * other client is a second one fighting for the name and is refused.
 */
function admitOverExisting(ws: WebSocket, existing: DeviceInfo, pid: number | null): boolean {
  if (pid !== null && existing.pid === pid) {
    log.info(`Device ${existing.device} reconnected before its old socket closed; retiring the old one`);
    devices.delete(existing.device);
    cancelStreamsFor(existing.device);
    try { existing.ws.terminate(); } catch {}
    return true;
  }
  log.info(`Device ${existing.device} already connected, rejecting new connection`);
  ws.close(4002, 'Device already connected');
  return false;
}

/** Reject before publishing the device or invoking any hello hooks. */
function acceptHelloDevice(ws: WebSocket, device: string, pid: number | null): boolean {
  if (!device) {
    ws.close(4001, 'Missing device name');
    return false;
  }
  if (!Object.hasOwn(getMachineRegistry(), device)) {
    ws.close(4005, 'Unknown device');
    return false;
  }
  const existing = devices.get(device);
  return !existing || existing.ws === ws || admitOverExisting(ws, existing, pid);
}

/**
 * Take a registered device online, or close the socket and return null for a rejected hello.
 * Reconcile its GPU count into machines.json; an absent/unparseable count leaves config alone.
 */
function registerHelloDevice(ws: WebSocket, msg: HelloFrame, remoteAddress: string | undefined): string | null {
  const device = msg.device;
  const pid = helloPid(msg);
  if (!acceptHelloDevice(ws, device, pid)) return null;
  const bundleHash = typeof msg.bundleHash === 'string' && msg.bundleHash ? msg.bundleHash : null;
  const platform = msg.platform || 'unknown';
  devices.set(device, {
    device, platform, capabilities: msg.capabilities || [],
    connectedAt: new Date(), lastHeartbeat: new Date(), bundleHash, pid, ws,
  });
  log.info(`Device connected: ${device} (${platform})`);
  offlineSince.delete(device);
  resumeDeviceCommands(device, inflightIds(msg));
  notifyOnline(device, true);
  recordRemoteClientConnected(device);
  void emitCortexEvent('cortex:client.connected', { device }).catch(() => {});
  applyReportedGpuCount(device, typeof msg.gpuCount === 'number' ? msg.gpuCount : null);
  try { updateHooks?.onHello(device, bundleHash); } catch (e) {
    log.warn(`onHello hook failed for ${device}: ${(e as Error).message}`);
  }
  try { lifecycleHooks?.onHello?.(device, { pid, loopback: isLoopbackAddress(remoteAddress) }); } catch (e) {
    log.warn(`lifecycle hello hook failed for ${device}: ${(e as Error).message}`);
  }
  return device;
}

function parseClientFrame(raw: string): ClientFrame | null {
  try {
    const msg = JSON.parse(raw);
    return msg && typeof msg.type === 'string' ? msg as ClientFrame : null;
  } catch {
    return null;
  }
}

function reportUpdateResult(device: string, frame: UpdateResultFrame): void {
  try {
    updateHooks?.onUpdateResult(device, {
      ok: !!frame.ok,
      hash: typeof frame.hash === 'string' ? frame.hash : undefined,
      error: typeof frame.error === 'string' ? frame.error : undefined,
    });
  } catch (e) {
    log.warn(`onUpdateResult hook failed for ${device}: ${(e as Error).message}`);
  }
}

/** Every frame but hello; `device` is null until this socket has said hello. */
function onClientFrame(frame: Exclude<ClientFrame, HelloFrame>, device: string | null): void {
  if (frame.type === 'result') return settleCommand(frame);
  if (!device) return;
  if (frame.type === 'heartbeat') {
    const info = devices.get(device);
    if (info) info.lastHeartbeat = new Date();
  } else if (frame.type === 'update-result') {
    reportUpdateResult(device, frame);
  }
}

// --- Server lifecycle ---

/**
 * Authenticate at the HTTP upgrade (before the WS is established): the client must send a valid
 * bearer token in the `x-cortex-token` header. Fail-closed — an unset server token or a
 * missing/mismatched header rejects the upgrade with 401. This is the no-Cloudflare gate.
 */
function verifyClientToken(
  info: { req: IncomingMessage },
  cb: (ok: boolean, code?: number, message?: string) => void,
): void {
  const provided = info.req.headers[AUTH_HEADER];
  const headerVal = Array.isArray(provided) ? provided[0] : provided;
  if (timingSafeEqualStr(getClientToken(), headerVal)) return cb(true);
  const from = info.req.socket?.remoteAddress || 'unknown';
  log.warn(`WS auth rejected from ${from}: ${headerVal ? 'invalid token' : 'missing token'}`);
  cb(false, 401, 'Unauthorized');
}

function serveControlSocket(ws: WebSocket, remoteAddress: string | undefined): void {
  let deviceName: string | null = null;

  ws.on('message', (raw) => {
    const frame = parseClientFrame(raw.toString());
    if (frame?.type === 'hello') deviceName = registerHelloDevice(ws, frame, remoteAddress);
    else if (frame) onClientFrame(frame, deviceName);
  });

  ws.on('close', (_code, reason) => {
    if (deviceName && devices.get(deviceName)?.ws === ws) {
      dropDevice(deviceName, reason.toString().trim() || undefined);
    }
  });

  ws.on('error', (err) => {
    log.error(`WebSocket error for ${deviceName || 'unknown'}: ${err.message}`);
  });
}

function onConnection(ws: WebSocket, req: IncomingMessage): void {
  // A reverse-stream callback rides this same port and token, distinguished only by path. It
  // carries raw bytes, never control JSON, so it must be handed off BEFORE the message loop —
  // and an unknown id is closed rather than trusted.
  const streamId = parseStreamId(req.url);
  if (!streamId) return serveControlSocket(ws, req.socket?.remoteAddress);
  if (!claimStream(streamId, ws)) {
    log.warn('reverse callback with an unknown stream id — closing');
    ws.close(4004, 'Unknown stream');
  }
}

/** Mark devices whose heartbeats stopped as offline. */
function evictStaleDevices(): void {
  const now = Date.now();
  const stale = [...devices.values()].filter((info) => now - info.lastHeartbeat.getTime() > HEARTBEAT_TIMEOUT_MS);
  for (const info of stale) {
    // Guard: only evict if entry hasn't been replaced by a reconnect
    if (devices.get(info.device) !== info) continue;
    try { info.ws.close(4003, 'Heartbeat timeout'); } catch {}
    dropDevice(info.device, 'Heartbeat timeout');
  }
}

/**
 * Accept a cortex-client WebSocket handed over by an HTTP server's `upgrade` event — the daemon's
 * main server, or the legacy standalone listener. The token is checked first (verifyClient), so an
 * unauthenticated handshake is refused with 401 before any WebSocket exists.
 */
function handleClientUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const server = wss;
  if (!server) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    socket.destroy();
    return;
  }
  server.handleUpgrade(req, socket, head, (ws) => server.emit('connection', ws, req));
}

/**
 * Start the hub. `port` is the one local clients and SSH reverse routes dial. With `listen`, the
 * hub also binds its own listener on that port (and `host`; unset means every interface) — the
 * dedicated client port older installs' remote clients still use. Without it, clients reach the hub
 * only through handleClientUpgrade on the main port.
 */
function startClientManager(port: number, host?: string, opts: { listen?: boolean } = { listen: true }): void {
  if (wss) {
    log.warn('Already running');
    return;
  }

  clientManagerPort = port;
  hubStartedAt = Date.now();
  lifecycleHooks?.onStart();

  wss = new WebSocketServer({ noServer: true, verifyClient: verifyClientToken });
  wss.on('connection', onConnection);
  wss.on('error', (err) => {
    log.error(`Server error: ${err.message}`);
  });
  if (opts.listen !== false) startStandaloneListener(port, host);
  else log.info(`Client hub started (clients connect on port ${port})`);

  heartbeatCheckInterval = setInterval(evictStaleDevices, 5000);
}

/** A listener of the hub's own; a failed bind is logged and the main port keeps serving clients. */
function startStandaloneListener(port: number, host?: string): void {
  const listener = http.createServer((_req, res) => { res.writeHead(426); res.end('Upgrade Required'); });
  listener.on('upgrade', (req, socket, head) => handleClientUpgrade(req, socket, head as Buffer));
  listener.on('error', (err) => log.error(`Client listener on port ${port} failed: ${err.message}`));
  listener.listen(port, host, () => log.info(`WebSocket server started on port ${port}`));
  standaloneListener = listener;
}

/** Bound address of the hub's own listener, or null when it has none (tests). */
function getClientListenerAddress(): AddressInfo | null {
  const address = standaloneListener?.address();
  return address && typeof address === 'object' ? address : null;
}

async function stopClientManager(): Promise<void> {
  if (heartbeatCheckInterval) clearInterval(heartbeatCheckInterval);
  heartbeatCheckInterval = null;

  rejectAllCommands(new Error('Client manager shutting down'));
  for (const device of [...onlineWaiters.keys()]) notifyOnline(device, false);
  offlineSince.clear();
  for (const [, info] of devices) {
    try { info.ws.close(1001, 'Server shutting down'); } catch {}
    emitDisconnected(info.device, SHUTDOWN_REASON);
  }
  devices.clear();

  const server = wss;
  wss = null;
  if (server) server.close();
  standaloneListener?.close();
  standaloneListener = null;
  await lifecycleHooks?.onStop();
  clientManagerPort = null;
  if (server) log.info('WebSocket server stopped');
}

// --- Device queries ---

function getOnlineDevices(): Array<{ device: string; platform: string; connectedAt: Date; lastHeartbeat: Date; capabilities: string[]; bundleHash: string | null }> {
  const result: Array<{ device: string; platform: string; connectedAt: Date; lastHeartbeat: Date; capabilities: string[]; bundleHash: string | null }> = [];
  for (const [, info] of devices) {
    result.push({
      device: info.device,
      platform: info.platform,
      connectedAt: info.connectedAt,
      lastHeartbeat: info.lastHeartbeat,
      capabilities: info.capabilities,
      bundleHash: info.bundleHash,
    });
  }
  return result;
}

function isDeviceOnline(device: string): boolean {
  return devices.has(device);
}

/**
 * Resolve true once `device` is online, or false when it stays away past its reconnect window —
 * counted from its last drop, or from the hub's start for one that has not connected since. A
 * call made after the window fails at once, so a device that is down for good costs nothing.
 */
function waitForDevice(device: string): Promise<boolean> {
  if (devices.has(device)) return Promise.resolve(true);
  if (!wss || !Object.hasOwn(getMachineRegistry(), device)) return Promise.resolve(false);
  const remaining = (offlineSince.get(device) ?? hubStartedAt) + getReconnectWindowMs() - Date.now();
  if (remaining <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const waiters = onlineWaiters.get(device) ?? new Set<(online: boolean) => void>();
    onlineWaiters.set(device, waiters);
    const done = (online: boolean): void => {
      clearTimeout(timer);
      waiters.delete(done);
      if (waiters.size === 0 && onlineWaiters.get(device) === waiters) onlineWaiters.delete(device);
      resolve(online);
    };
    const timer = setTimeout(() => done(false), remaining);
    waiters.add(done);
  });
}

/** The port local clients and SSH reverse routes dial, or null while the hub is stopped. */
function getClientManagerPort(): number | null {
  return clientManagerPort;
}

// --- Command routing ---

/**
 * Send one fire-and-forget JSON message over a device's control socket. `sendCommand` is a
 * request/response round trip; the reverse channel's `open-stream` has no reply on this socket at
 * all — the device answers by dialing a new WebSocket back, so there is nothing to await here.
 */
function sendControlMessage(device: string, message: ServerFrame): void {
  openSocket(device).send(JSON.stringify(message));
}


function sendCommand(device: string, command: CommandParams): Promise<any> {
  let ws: WebSocket;
  try { ws = openSocket(device); } catch (err) { return Promise.reject(err); }

  const commandId = crypto.randomBytes(8).toString('hex');
  const timeoutMs = command.timeout || (
    command.action === 'bash' ? DEFAULT_COMMAND_TIMEOUT_MS : FILE_COMMAND_TIMEOUT_MS
  );

  return new Promise((resolve, reject) => {
    trackCommand(commandId, device, timeoutMs, resolve, reject);
    try {
      const frame: ServerFrame = { type: 'command', commandId, action: command.action, params: command.params };
      ws.send(JSON.stringify(frame));
    } catch (err) {
      untrackCommand(commandId);
      reject(new Error(`Failed to send command to "${device}": ${(err as Error).message}`));
    }
  });
}

export {
  startClientManager,
  stopClientManager,
  handleClientUpgrade,
  getClientListenerAddress,
  getOnlineDevices,
  isDeviceOnline,
  waitForDevice,
  getClientManagerPort,
  sendCommand,
  sendControlMessage,
  setClientUpdateHooks,
  setHubLifecycleHooks,
};
