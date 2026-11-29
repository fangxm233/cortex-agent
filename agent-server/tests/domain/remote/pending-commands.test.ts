import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECONNECT_WINDOW_MS,
  holdDeviceCommands,
  rejectAllCommands,
  resumeDeviceCommands,
  settleCommand,
  trackCommand,
} from '@domain/remote/pending-commands.js';

function track(id: string, device: string, timeoutMs = 600_000): Promise<unknown> {
  return new Promise((resolve, reject) => trackCommand(id, device, timeoutMs, resolve, reject));
}

const disconnected = (device: string) => new Error(`Device "${device}" disconnected`);

describe('pending commands across a disconnect', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    rejectAllCommands(new Error('test cleanup'));
    vi.useRealTimers();
  });

  it('holds a dropped device\'s commands for the reconnect window, then fails them', async () => {
    const outcome = track('a', 'dev').catch((err: Error) => err.message);
    holdDeviceCommands('dev', disconnected('dev'));

    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS - 1);
    let settled = false;
    void outcome.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toMatch(/disconnected/);
  });

  it('keeps the commands the device still holds when it reconnects, and their results settle them', async () => {
    const kept = track('kept', 'dev');
    const lost = track('lost', 'dev').catch((err: Error) => err.message);
    holdDeviceCommands('dev', disconnected('dev'));

    resumeDeviceCommands('dev', ['kept']);
    await expect(lost).resolves.toMatch(/result was lost/);

    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS * 2);
    settleCommand({ type: 'result', commandId: 'kept', success: true, data: { stdout: 'ok' } });
    await expect(kept).resolves.toEqual({ stdout: 'ok' });
  });

  it('fails every held command when the reconnecting client cannot carry commands over', async () => {
    const outcome = track('a', 'dev').catch((err: Error) => err.message);
    holdDeviceCommands('dev', disconnected('dev'));

    resumeDeviceCommands('dev', undefined);

    await expect(outcome).resolves.toMatch(/result was lost/);
  });

  it('leaves other devices\' commands alone', async () => {
    const other = track('b', 'other');
    holdDeviceCommands('dev', disconnected('dev'));
    resumeDeviceCommands('dev', []);
    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);

    settleCommand({ type: 'result', commandId: 'b', success: true, data: 1 });
    await expect(other).resolves.toBe(1);
  });

  it('still times a held command out at its own deadline', async () => {
    const outcome = track('a', 'dev', 5_000).catch((err: Error) => err.message);
    holdDeviceCommands('dev', disconnected('dev'));

    await vi.advanceTimersByTimeAsync(5_000);

    await expect(outcome).resolves.toMatch(/timed out after 5s/);
  });

  it('ignores a result for a command that already settled', async () => {
    const outcome = track('a', 'dev');
    settleCommand({ type: 'result', commandId: 'a', success: true, data: 'first' });
    settleCommand({ type: 'result', commandId: 'a', success: true, data: 'again' });

    await expect(outcome).resolves.toBe('first');
  });
});
