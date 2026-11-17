import { describe, expect, test } from 'vitest';
import type { MonitorRecord } from '../../../src/store/monitor-repo.js';
import {
  BATCH_MS, DEVICE_READ_MS, LOCAL_READ_MS, MIN_GAP_MS, UNREACHABLE_MS,
  afterWake, applyDeadline, applyRead, applyReadFailure, capEnd, clampInt, isLastWake, readDue, wakeDue,
  type MonitorRead,
} from '../../../src/domain/monitors/policy.js';

const T0 = 1_000_000;

function record(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: 'mon_1', label: 'train', command: 'tail -F log', device: null, cwd: '/tmp',
    owner: { sessionId: 's1', channel: 'web:s1', project: null },
    createdAt: T0, expiresAt: T0 + 3_600_000, maxWakes: 20,
    offset: 0, pending: [], omitted: 0, pendingSince: null,
    wakes: 0, lastWakeAt: null, lastReadAt: null, readFailingSince: null, end: null,
    ...overrides,
  };
}

function read(text: string, overrides: Partial<MonitorRead> = {}): MonitorRead {
  return { chunk: Buffer.from(text), full: false, exitCode: null, alive: true, stderrTail: '', ...overrides };
}

describe('clampInt', () => {
  test('falls back on junk, floors, and caps', () => {
    expect(clampInt(undefined, 60, 1440)).toBe(60);
    expect(clampInt(-5, 60, 1440)).toBe(60);
    expect(clampInt(90.7, 60, 1440)).toBe(90);
    expect(clampInt(99999, 60, 1440)).toBe(1440);
  });
});

describe('readDue', () => {
  test('local reads every LOCAL_READ_MS, device reads every DEVICE_READ_MS', () => {
    expect(readDue(record(), T0)).toBe(true);
    expect(readDue(record({ lastReadAt: T0 }), T0 + LOCAL_READ_MS - 1)).toBe(false);
    expect(readDue(record({ lastReadAt: T0 }), T0 + LOCAL_READ_MS)).toBe(true);
    expect(readDue(record({ device: 'lab', lastReadAt: T0 }), T0 + LOCAL_READ_MS)).toBe(false);
    expect(readDue(record({ device: 'lab', lastReadAt: T0 }), T0 + DEVICE_READ_MS)).toBe(true);
  });
});

describe('applyRead', () => {
  test('buffers complete lines, advances the offset by bytes, stamps pendingSince once', () => {
    const m = applyRead(record(), read('a\nb\npart'), T0);
    expect(m.pending).toEqual(['a', 'b']);
    expect(m.offset).toBe(4);
    expect(m.pendingSince).toBe(T0);
    const m2 = applyRead(m, read('part\nc\n'), T0 + 2000);
    expect(m2.pending).toEqual(['a', 'b', 'part', 'c']);
    expect(m2.pendingSince).toBe(T0);
    expect(m2.end).toBeNull();
  });

  test('an exit ends the monitor and flushes the last partial line', () => {
    const m = applyRead(record(), read('x\nlast', { exitCode: 0, alive: false }), T0);
    expect(m.pending).toEqual(['x', 'last']);
    expect(m.end).toEqual({ reason: 'exit', detail: 'the command exited with code 0' });
  });

  test('a failing exit carries the stderr tail', () => {
    const m = applyRead(record(), read('', { exitCode: 2, alive: false, stderrTail: 'boom' }), T0);
    expect(m.end?.reason).toBe('exit');
    expect(m.end?.stderr).toBe('boom');
  });

  test('an exit is not final while output is still waiting beyond the read cap', () => {
    const m = applyRead(record(), read('a\nb', { exitCode: 0, alive: false, full: true }), T0);
    expect(m.end).toBeNull();
    expect(m.pending).toEqual(['a']);
  });

  test('a dead process with no exit code is lost', () => {
    expect(applyRead(record(), read('', { alive: false }), T0).end?.reason).toBe('lost');
  });

  test('a successful read clears a failure streak', () => {
    const m = applyRead(record({ readFailingSince: T0 - 1000 }), read(''), T0);
    expect(m.readFailingSince).toBeNull();
    expect(m.lastReadAt).toBe(T0);
  });
});

describe('wakeDue', () => {
  test('waits out the batch window after the first pending line', () => {
    const m = record({ pending: ['a'], pendingSince: T0 });
    expect(wakeDue(m, T0 + BATCH_MS - 1)).toBe(false);
    expect(wakeDue(m, T0 + BATCH_MS)).toBe(true);
  });

  test('keeps the minimum gap after the previous wake', () => {
    const m = record({ pending: ['a'], pendingSince: T0, lastWakeAt: T0 });
    expect(wakeDue(m, T0 + MIN_GAP_MS - 1)).toBe(false);
    expect(wakeDue(m, T0 + MIN_GAP_MS)).toBe(true);
  });

  test('never with nothing pending or once ended', () => {
    expect(wakeDue(record(), T0 + 10 * MIN_GAP_MS)).toBe(false);
    const ended = record({ pending: ['a'], pendingSince: T0, end: { reason: 'lost', detail: '' } });
    expect(wakeDue(ended, T0 + 10 * MIN_GAP_MS)).toBe(false);
  });
});

describe('wake accounting', () => {
  test('afterWake clears the buffer and counts the wake', () => {
    const m = afterWake(record({ pending: ['a'], omitted: 3, pendingSince: T0, wakes: 4 }), T0 + 5000);
    expect(m).toMatchObject({ pending: [], omitted: 0, pendingSince: null, wakes: 5, lastWakeAt: T0 + 5000 });
  });

  test('the wake that reaches maxWakes is the last one', () => {
    expect(isLastWake(record({ wakes: 18, maxWakes: 20 }))).toBe(false);
    expect(isLastWake(record({ wakes: 19, maxWakes: 20 }))).toBe(true);
    expect(capEnd(record({ maxWakes: 20 }))).toEqual({ reason: 'cap', detail: 'it reached its limit of 20 wakes' });
  });
});

describe('ending without output', () => {
  test('applyDeadline expires at expiresAt', () => {
    const m = record();
    expect(applyDeadline(m, m.expiresAt - 1).end).toBeNull();
    expect(applyDeadline(m, m.expiresAt).end).toEqual({ reason: 'expired', detail: 'it reached its 1h deadline' });
  });

  test('read failures end the monitor only after UNREACHABLE_MS', () => {
    const first = applyReadFailure(record({ device: 'lab' }), T0);
    expect(first.readFailingSince).toBe(T0);
    expect(first.end).toBeNull();
    const later = applyReadFailure(first, T0 + UNREACHABLE_MS);
    expect(later.end?.reason).toBe('unreachable');
    expect(later.end?.detail).toMatch(/^device lab has been unreachable since \d\d:\d\d$/);
  });
});
