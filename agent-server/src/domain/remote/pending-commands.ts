import type { ResultFrame } from './client-protocol.js';

/**
 * How long a dropped device has to come back. Its in-flight commands stay pending that long, since
 * they keep running on the device and their results arrive after the reconnect; a new command for
 * it waits up to the end of the window instead of failing at once. Nearly every drop of a tunneled
 * device heals within seconds; a device gone longer than this fails fast.
 */
export const RECONNECT_WINDOW_MS = 60_000;

interface PendingCommand {
  device: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingCommand>();
const holds = new Map<string, ReturnType<typeof setTimeout>>();
let reconnectWindowMs = RECONNECT_WINDOW_MS;

export function getReconnectWindowMs(): number {
  return reconnectWindowMs;
}

/** Await `commandId`'s result frame; it fails on its own after `timeoutMs`. */
export function trackCommand(
  commandId: string,
  device: string,
  timeoutMs: number,
  resolve: (data: unknown) => void,
  reject: (error: Error) => void,
): void {
  const timer = setTimeout(() => {
    pending.delete(commandId);
    reject(new Error(`Command to "${device}" timed out after ${timeoutMs / 1000}s`));
  }, timeoutMs);
  pending.set(commandId, { device, resolve, reject, timer });
}

/** Forget a command whose frame never went out; the caller reports that failure itself. */
export function untrackCommand(commandId: string): void {
  const entry = pending.get(commandId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(commandId);
}

/** A result frame. One for a command that already settled (a resend) is ignored. */
export function settleCommand(frame: ResultFrame): void {
  const entry = frame.commandId ? pending.get(frame.commandId) : undefined;
  if (!entry) return;
  untrackCommand(frame.commandId);
  if (frame.success) entry.resolve(frame.data);
  else entry.reject(new Error(frame.error || 'Command failed'));
}

function rejectWhere(match: (id: string, entry: PendingCommand) => boolean, error: Error): void {
  for (const [id, entry] of [...pending]) {
    if (!match(id, entry)) continue;
    untrackCommand(id);
    entry.reject(error);
  }
}

function clearHold(device: string): void {
  clearTimeout(holds.get(device));
  holds.delete(device);
}

/** `device` dropped: keep its commands pending for the reconnect window, then fail them with `error`. */
export function holdDeviceCommands(device: string, error: Error): void {
  clearHold(device);
  if (![...pending.values()].some((entry) => entry.device === device)) return;
  holds.set(device, setTimeout(() => {
    holds.delete(device);
    rejectWhere((_id, entry) => entry.device === device, error);
  }, reconnectWindowMs));
}

/**
 * `device` is back. Keep the commands it reports in `inflight` and fail the rest, whose results it
 * no longer has. `undefined` comes from a client too old to carry commands over, which has none.
 */
export function resumeDeviceCommands(device: string, inflight: readonly string[] | undefined): void {
  clearHold(device);
  const kept = new Set(inflight ?? []);
  const error = new Error(`Device "${device}" disconnected and the command's result was lost`);
  rejectWhere((id, entry) => entry.device === device && !kept.has(id), error);
}

export function rejectAllCommands(error: Error): void {
  for (const device of [...holds.keys()]) clearHold(device);
  rejectWhere(() => true, error);
}

export function _setReconnectWindowForTesting(ms: number | null): void {
  reconnectWindowMs = ms ?? RECONNECT_WINDOW_MS;
}
