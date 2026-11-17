// When a monitor reads, when it wakes its session, and when it ends. Pure functions over a
// MonitorRecord: the service supplies the clock and the read results, and persists what comes back.

import { formatDuration } from '@core/format-duration.js';
import type { MonitorEnd, MonitorRecord } from '@store/monitor-repo.js';
import { bufferLines, takeLines } from './lines.js';

/** Lines arriving within this window after the first undelivered one share its wake. */
export const BATCH_MS = 3_000;
/** At most one wake per monitor in this interval; lines in between wait for the next one. */
export const MIN_GAP_MS = 30_000;
/** A device whose reads keep failing this long ends the monitor. */
export const UNREACHABLE_MS = 10 * 60_000;
export const LOCAL_READ_MS = 2_000;
export const DEVICE_READ_MS = 15_000;
export const DEFAULT_TIMEOUT_MIN = 60;
export const MAX_TIMEOUT_MIN = 1440;
export const DEFAULT_MAX_WAKES = 20;
export const MAX_MAX_WAKES = 100;

/** One read of the command's state: new stdout bytes from the offset, and whether it still runs. */
export interface MonitorRead {
  chunk: Buffer;
  /** The read hit its byte cap; more stdout is waiting. */
  full: boolean;
  exitCode: number | null;
  alive: boolean;
  stderrTail: string;
}

/** A positive integer from tool input, `fallback` when absent or junk, never above `max`. */
export function clampInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), max);
}

export function readDue(m: MonitorRecord, now: number): boolean {
  const interval = m.device ? DEVICE_READ_MS : LOCAL_READ_MS;
  return m.lastReadAt === null || now - m.lastReadAt >= interval;
}

function clockTime(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

function exitEnd(read: MonitorRead): MonitorEnd {
  if (read.exitCode === null) return { reason: 'lost', detail: 'its process is gone and left no exit code' };
  const detail = `the command exited with code ${read.exitCode}`;
  const stderr = read.exitCode !== 0 && read.stderrTail ? read.stderrTail : '';
  return stderr ? { reason: 'exit', detail, stderr } : { reason: 'exit', detail };
}

/** Fold one successful read in. An exited (or vanished) command ends the monitor once its
 *  stdout has been read to the end. */
export function applyRead(m: MonitorRecord, read: MonitorRead, now: number): MonitorRecord {
  const final = !read.full && (read.exitCode !== null || !read.alive);
  const { lines, consumed } = takeLines(read.chunk, { full: read.full, final });
  const buffered = bufferLines(m.pending, m.omitted, lines);
  const next: MonitorRecord = {
    ...m,
    ...buffered,
    offset: m.offset + consumed,
    pendingSince: m.pendingSince ?? (lines.length > 0 ? now : null),
    lastReadAt: now,
    readFailingSince: null,
  };
  return final ? { ...next, end: exitEnd(read) } : next;
}

/** A failed read. One blip is retried on the next tick; a streak of UNREACHABLE_MS ends it. */
export function applyReadFailure(m: MonitorRecord, now: number): MonitorRecord {
  const since = m.readFailingSince ?? now;
  const next: MonitorRecord = { ...m, lastReadAt: now, readFailingSince: since };
  if (now - since < UNREACHABLE_MS) return next;
  const where = m.device ? `device ${m.device}` : 'this machine';
  return { ...next, end: { reason: 'unreachable', detail: `${where} has been unreachable since ${clockTime(since)}` } };
}

export function applyDeadline(m: MonitorRecord, now: number): MonitorRecord {
  if (m.end || now < m.expiresAt) return m;
  const detail = `it reached its ${formatDuration(m.expiresAt - m.createdAt)} deadline`;
  return { ...m, end: { reason: 'expired', detail } };
}

export function wakeDue(m: MonitorRecord, now: number): boolean {
  if (m.end || m.pending.length === 0 || m.pendingSince === null) return false;
  const batched = now - m.pendingSince >= BATCH_MS;
  return batched && (m.lastWakeAt === null || now - m.lastWakeAt >= MIN_GAP_MS);
}

/** The next wake uses up the monitor's wake budget, so it is delivered as its final one. */
export function isLastWake(m: MonitorRecord): boolean {
  return m.wakes + 1 >= m.maxWakes;
}

export function capEnd(m: MonitorRecord): MonitorEnd {
  return { reason: 'cap', detail: `it reached its limit of ${m.maxWakes} wakes` };
}

export function afterWake(m: MonitorRecord, now: number): MonitorRecord {
  return { ...m, pending: [], omitted: 0, pendingSince: null, wakes: m.wakes + 1, lastWakeAt: now };
}
