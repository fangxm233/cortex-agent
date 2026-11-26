// Monitors: a command the server runs detached and watches, waking the owning session with the
// lines it prints. The agent's alternative is a `sleep N; tail log` poll that re-reads the whole
// context every N seconds; a monitor costs nothing until output arrives, and then one wake per batch.
//
// One loop serves every monitor. Each tick reads whatever is due (`policy.readDue`), wakes the owner
// when a batch is ready (`policy.wakeDue`), and ends monitors that exited, expired, ran out of wakes
// or lost their device. State lives in `monitors.json`, so a restarted server resumes every monitor
// from the stdout offset it reached; the commands themselves never noticed the restart.

import { randomBytes } from 'node:crypto';
import { createLogger } from '@core/log.js';
import { isDeviceOnline, sendCommand } from '@domain/remote/client-manager.js';
import { buildEndNotice, buildEventNotice } from '@domain/monitors/notice.js';
import {
  DEFAULT_MAX_WAKES, DEFAULT_TIMEOUT_MIN, MAX_MAX_WAKES, MAX_TIMEOUT_MIN,
  afterWake, applyDeadline, applyRead, applyReadFailure, capEnd, clampInt, isLastWake, readDue, wakeDue,
} from '@domain/monitors/policy.js';
import {
  cleanupScript, launchScript, monitorDir, parsePid, parseRead, readScript, runLocalBash, type MonitorShell,
} from '@domain/monitors/runner.js';
import { monitorRepo, type MonitorOwner, type MonitorRecord, type MonitorRepo } from '@store/monitor-repo.js';
import { deliverWakeTurn } from './waitpoint-notifier.js';

const log = createLogger('monitors');

const TICK_MS = 2_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 15_000;

export interface MonitorServiceDeps {
  repo: Pick<MonitorRepo, 'get' | 'list' | 'put' | 'replace' | 'remove'>;
  shell: MonitorShell;
  /** Admission or durable quota handoff, not a model-consumption ACK. Throws on failure. */
  deliver: (channel: string, text: string, tag: string, deliveryId?: string) => Promise<void>;
  isDeviceOnline: (device: string) => boolean;
  now: () => number;
  newId: () => string;
}

async function remoteBash(device: string, script: string, timeoutMs: number): Promise<string> {
  const result = await sendCommand(device, { action: 'bash', params: { command: script, timeout: timeoutMs }, timeout: timeoutMs });
  return String(result?.stdout ?? '');
}

export const productionMonitorDeps: MonitorServiceDeps = {
  repo: monitorRepo,
  shell: (device, script, timeoutMs) => (device ? remoteBash(device, script, timeoutMs) : runLocalBash(script, timeoutMs)),
  deliver: (channel, text, tag, deliveryId) => deliverWakeTurn(channel, text, tag, undefined, 'monitor', deliveryId),
  isDeviceOnline,
  now: () => Date.now(),
  newId: () => `mon_${randomBytes(4).toString('hex')}`,
};

export interface StartMonitorInput {
  command: string;
  label: string;
  owner: MonitorOwner;
  device: string | null;
  cwd: string | null;
  timeoutMinutes?: unknown;
  maxWakes?: unknown;
}

function newRecord(input: StartMonitorInput, id: string, now: number): MonitorRecord {
  const minutes = clampInt(input.timeoutMinutes, DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_MIN);
  return {
    id, label: input.label, command: input.command, owner: input.owner,
    device: input.device, cwd: input.device ? null : input.cwd,
    createdAt: now, expiresAt: now + minutes * 60_000,
    maxWakes: clampInt(input.maxWakes, DEFAULT_MAX_WAKES, MAX_MAX_WAKES),
    offset: 0, pending: [], omitted: 0, pendingSince: null,
    wakes: 0, lastWakeAt: null, lastReadAt: null, readFailingSince: null, end: null,
  };
}

/** Launch the command detached and register the monitor. Throws when it cannot start. */
export async function startMonitor(
  input: StartMonitorInput, deps: MonitorServiceDeps = productionMonitorDeps,
): Promise<MonitorRecord> {
  if (!input.command.trim() || !input.label.trim()) throw new Error('command and label are required');
  if (input.device && !deps.isDeviceOnline(input.device)) throw new Error(`device ${input.device} is not connected`);
  const record = newRecord(input, deps.newId(), deps.now());
  const dir = monitorDir(record.id, record.device);
  parsePid(await deps.shell(record.device, launchScript(dir, record.command, record.cwd), LAUNCH_TIMEOUT_MS));
  await deps.repo.put(record);
  log.info(`started ${record.id} "${record.label}"${record.device ? ` on ${record.device}` : ''} for ${record.owner.sessionId}`);
  return record;
}

/** Kill the command and remove its files. Best effort: an unreachable device keeps its leftovers. */
async function cleanup(m: MonitorRecord, deps: MonitorServiceDeps): Promise<void> {
  try {
    await deps.shell(m.device, cleanupScript(monitorDir(m.id, m.device)), CLEANUP_TIMEOUT_MS);
  } catch (error) {
    log.warn(`${m.id}: cleanup failed: ${(error as Error).message}`);
  }
}

/** End a monitor without a final wake: whoever stops it already knows. False when it is gone. */
export async function cancelMonitor(id: string, deps: MonitorServiceDeps = productionMonitorDeps): Promise<boolean> {
  const m = await deps.repo.get(id);
  if (!m || !(await deps.repo.remove(id))) return false;
  await cleanup(m, deps);
  log.info(`stopped ${id}`);
  return true;
}

/** `monitor_stop`: no final wake — the agent asked for it. */
export async function stopMonitor(
  id: string, sessionId: string, deps: MonitorServiceDeps = productionMonitorDeps,
): Promise<{ id: string; stopped: true }> {
  const m = await deps.repo.get(id);
  if (!m || m.owner.sessionId !== sessionId || !(await cancelMonitor(id, deps))) {
    const mine = (await deps.repo.list()).filter((r) => r.owner.sessionId === sessionId).map((r) => r.id);
    throw new Error(`unknown monitor ${id}; this session's monitors: ${mine.join(', ') || 'none'}`);
  }
  return { id, stopped: true };
}

/** Deleted sessions take their monitors with them. */
export async function stopMonitorsForSessions(
  sessionIds: Iterable<string>, deps: MonitorServiceDeps = productionMonitorDeps,
): Promise<number> {
  const ids = new Set(sessionIds);
  const owned = (await deps.repo.list()).filter((m) => ids.has(m.owner.sessionId));
  for (const m of owned) {
    await deps.repo.remove(m.id);
    await cleanup(m, deps);
  }
  return owned.length;
}

async function readIfDue(m: MonitorRecord, deps: MonitorServiceDeps, now: number): Promise<MonitorRecord> {
  if (!readDue(m, now)) return m;
  try {
    if (m.device && !deps.isDeviceOnline(m.device)) throw new Error('device offline');
    const stdout = await deps.shell(m.device, readScript(monitorDir(m.id, m.device), m.offset), READ_TIMEOUT_MS);
    return applyRead(m, parseRead(stdout), now);
  } catch (error) {
    log.warn(`${m.id}: read failed: ${(error as Error).message}`);
    return applyReadFailure(m, now);
  }
}

function freezeBatch(m: MonitorRecord): MonitorRecord {
  if (m.handoff) return m;
  const kind = m.end ? `end:${m.end.reason}` : 'output';
  return { ...m, handoff: {
    deliveryId: `monitor:${m.id}:wake:${m.wakes}:offset:${m.offset}:${kind}`,
    text: m.end ? buildEndNotice(m) : buildEventNotice(m),
  } };
}

/** Stop the command, then hand off the final wake. Failure keeps its frozen identity for retry. */
async function finish(record: MonitorRecord, deps: MonitorServiceDeps): Promise<void> {
  const m = freezeBatch(record);
  if (!(await deps.repo.replace(m))) return;
  await cleanup(m, deps);
  await deps.deliver(m.owner.channel, m.handoff!.text, m.id, m.handoff!.deliveryId);
  await deps.repo.remove(m.id);
  log.info(`${m.id} ended (${m.end?.reason})`);
}

async function wake(record: MonitorRecord, deps: MonitorServiceDeps, now: number): Promise<void> {
  const m = freezeBatch(record);
  if (!(await deps.repo.replace(m))) return;
  await deps.deliver(m.owner.channel, m.handoff!.text, m.id, m.handoff!.deliveryId);
  const next = afterWake(m, now);
  delete next.handoff;
  await deps.repo.replace(next);
}

/** One monitor, one tick: read, then end, wake, or just persist what the read changed. */
export async function advanceMonitor(m: MonitorRecord, deps: MonitorServiceDeps): Promise<void> {
  const now = deps.now();
  // Retry the persisted batch before extending its range or changing output into an end notice.
  if (m.handoff) return m.end ? finish(m, deps) : wake(m, deps, now);
  const next = m.end ? m : applyDeadline(await readIfDue(m, deps, now), now);
  if (next.end) return finish(next, deps);
  if (!wakeDue(next, now)) {
    if (next !== m) await deps.repo.replace(next);
    return;
  }
  if (isLastWake(next)) return finish({ ...next, end: capEnd(next) }, deps);
  return wake(next, deps, now);
}

export async function tickMonitors(deps: MonitorServiceDeps = productionMonitorDeps): Promise<void> {
  for (const m of await deps.repo.list()) {
    try {
      await advanceMonitor(m, deps);
    } catch (error) {
      log.error(`${m.id}: ${(error as Error).message}`);
    }
  }
}

let loopTimer: NodeJS.Timeout | null = null;
let loopActive = false;

/** The self-rearming tick loop: a slow tick (a device read) delays the next instead of overlapping. */
export function startMonitorLoop(deps: MonitorServiceDeps = productionMonitorDeps): void {
  loopActive = true;
  const run = async (): Promise<void> => {
    await tickMonitors(deps).catch((error) => log.error(`tick failed: ${(error as Error).message}`));
    if (!loopActive) return;
    loopTimer = setTimeout(() => { void run(); }, TICK_MS);
    loopTimer.unref?.();
  };
  void run();
}

export function stopMonitorLoop(): void {
  loopActive = false;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = null;
}
