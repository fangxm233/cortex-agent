import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServerUpdateCoordinator } from '../src/domain/system/server-update-check.js';
import { createUiUpdatePrompt } from '../src/orchestration/interactions/ui-update-prompt.js';
import type { UpdateState } from '../src/domain/system/update-state.js';
import type { UpdateChoice, UpdatePrompt } from '../src/domain/system/update-prompt.js';
import {
  _resetServerUpdateStatus, answerServerUpdatePrompt, getServerUpdateStatus,
  reportServerUpdateInstalled,
} from '../src/domain/system/update-ui-state.js';
import { handleSystemApplyUpdate } from '../src/domain/ui-service/mutate/system.js';
import { runFile, type ExecResult } from '../src/core/exec-async.js';

const settings = vi.hoisted(() => ({ serverUpdateDisable: false, serverAutoUpdate: false }));
vi.mock('../src/core/settings.js', () => ({ getSettings: () => settings }));
vi.mock('../src/core/exec-async.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/exec-async.js')>(), runFile: vi.fn(),
}));
const available = { status: 'available', update: { version: '9999.1.1' } };
const failed = (failure: string, detail?: string) => ({
  status: 'error', reason: 'check_failed', failure, ...(detail ? { detail } : {}),
});
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function fixture(fallback: UpdatePrompt = { ask: async () => null }, fallbackMs = 600_000) {
  let state: UpdateState = {};
  const prompt = createUiUpdatePrompt(fallback, { fallbackMs });
  const ask = vi.spyOn(prompt, 'ask');
  const getLatest = vi.fn(async () => '9999.1.1' as string | null);
  const installWhenIdle = vi.fn();
  const loadState = vi.fn(() => state);
  const saveState = vi.fn((next: UpdateState) => { state = next; });
  const coordinator = createServerUpdateCoordinator({ prompt, getLatest, installWhenIdle, loadState, saveState });
  return { coordinator, ask, getLatest, installWhenIdle, loadState, saveState };
}

beforeEach(() => {
  vi.stubEnv('CORTEX_REPO', '');
  settings.serverUpdateDisable = false;
  settings.serverAutoUpdate = false;
  _resetServerUpdateStatus();
});
afterEach(async () => {
  answerServerUpdatePrompt('cancel');
  await tick();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('shared server update discovery', () => {
  it('returns available with a published prompt without waiting or installing', async () => {
    const f = fixture();
    expect(await f.coordinator.check()).toEqual(available);
    expect(getServerUpdateStatus()).toEqual({ state: 'prompting', available: '9999.1.1' });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
    expect(f.saveState).toHaveBeenCalledTimes(1);
  });

  it('coalesces background/manual lookups and reuses a pending prompt', async () => {
    const f = fixture();
    let resolve!: (version: string) => void;
    f.getLatest.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const background = f.coordinator.check();
    const manual = f.coordinator.check();
    await tick();
    resolve('9999.1.1');
    expect(await background).toEqual(available);
    expect(await manual).toEqual(available);
    expect(f.getLatest).toHaveBeenCalledTimes(1);
    f.getLatest.mockResolvedValue('9999.1.1');
    expect(await f.coordinator.check()).toEqual(available);
    expect(f.getLatest).toHaveBeenCalledTimes(2);
    expect(f.ask).toHaveBeenCalledTimes(1);
    answerServerUpdatePrompt('apply');
    expect(answerServerUpdatePrompt('apply')).toBe(false);
    await tick();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
  });

  it('supersedes changed releases without losing the new prompt ownership', async () => {
    const f = fixture();
    await f.coordinator.check();
    const firstAnswer = f.ask.mock.results[0].value;
    f.getLatest.mockResolvedValue('9999.1.2');
    const next = { status: 'available', update: { version: '9999.1.2' } };
    expect(await f.coordinator.check()).toEqual(next);
    expect(await firstAnswer).toBeNull();
    expect(getServerUpdateStatus()).toEqual({ state: 'prompting', available: '9999.1.2' });
    expect(await f.coordinator.check()).toEqual(next);
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.getLatest).toHaveBeenCalledTimes(3);
    expect(f.installWhenIdle).not.toHaveBeenCalled();
    answerServerUpdatePrompt('apply');
    await tick();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(f.saveState).toHaveBeenLastCalledWith(expect.objectContaining({ lastPromptedVersion: '9999.1.2' }));
  });

  it.each(['apply', 'skip', 'reject'] as const)('ignores a superseded prompt late %s', async (choice) => {
    const f = fixture();
    let resolve!: (choice: UpdateChoice) => void;
    let reject!: (error: Error) => void;
    f.ask.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    await f.coordinator.check();
    f.getLatest.mockResolvedValue('9999.1.2');
    await f.coordinator.check();
    if (choice === 'reject') reject(new Error('stale failure'));
    else resolve(choice);
    await tick();
    expect(f.installWhenIdle).not.toHaveBeenCalled();
    expect(f.saveState).toHaveBeenCalledTimes(2);
    expect(getServerUpdateStatus()).toEqual({ state: 'prompting', available: '9999.1.2' });
    await f.coordinator.check();
    expect(f.ask).toHaveBeenCalledTimes(2);
    answerServerUpdatePrompt('apply');
    await tick();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['null', failed('bad_version')],
    ['invalid', failed('bad_version', 'invalid')],
    ['reject', failed('exception:Error', 'registry down')],
  ])('reports a fresh %s lookup failure despite pending consent', async (failure, expected) => {
    const f = fixture();
    await f.coordinator.check();
    if (failure === 'reject') f.getLatest.mockRejectedValueOnce(new Error('registry down'));
    else f.getLatest.mockResolvedValueOnce(failure === 'null' ? null : 'invalid');
    expect(await f.coordinator.check()).toEqual(expected);
    expect(f.getLatest).toHaveBeenCalledTimes(2);
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(f.installWhenIdle).not.toHaveBeenCalled();
    expect(await f.coordinator.check()).toEqual(available);
    expect(f.ask).toHaveBeenCalledTimes(1);
  });

  it('cancels pending consent when fresh discovery says current', async () => {
    const f = fixture();
    await f.coordinator.check();
    const answer = f.ask.mock.results[0].value;
    f.getLatest.mockResolvedValue('2020.1.1');
    expect(await f.coordinator.check()).toEqual({ status: 'current' });
    expect(getServerUpdateStatus()).toEqual({ state: 'idle', available: null });
    expect(await answer).toBe('cancel');
    expect(answerServerUpdatePrompt('apply')).toBe(false);
    expect(f.installWhenIdle).not.toHaveBeenCalled();
  });

  it('does not reopen consent if installation starts during fresh discovery', async () => {
    const f = fixture();
    await f.coordinator.check();
    let resolve!: (version: string) => void;
    f.getLatest.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const check = f.coordinator.check();
    await tick();
    answerServerUpdatePrompt('apply');
    await tick();
    resolve('9999.1.2');
    expect(await check).toEqual({ status: 'skipped', reason: 'update_in_progress' });
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(getServerUpdateStatus().state).toBe('waiting');
  });

  it('performs fresh discovery after current and after a cancelled prompt', async () => {
    const f = fixture();
    f.getLatest.mockResolvedValueOnce('2020.1.1');
    expect(await f.coordinator.check()).toEqual({ status: 'current' });
    expect(await f.coordinator.check()).toEqual(available);
    answerServerUpdatePrompt('cancel');
    await tick();
    expect(await f.coordinator.check()).toEqual(available);
    expect(f.getLatest).toHaveBeenCalledTimes(3);
    expect(f.ask).toHaveBeenCalledTimes(2);
  });

  it('requires consent exactly once and skips installing/restarting', async () => {
    const f = fixture();
    await f.coordinator.check();
    const first = await handleSystemApplyUpdate({});
    const second = await handleSystemApplyUpdate({});
    expect(first.ok && first.data.accepted).toBe(true);
    expect(second.ok && second.data.accepted).toBe(false);
    await tick();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason: 'update_in_progress' });
    reportServerUpdateInstalled();
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason: 'update_in_progress' });
    expect(f.getLatest).toHaveBeenCalledTimes(1);
  });

  it('preserves skip policy and permits a later different release', async () => {
    const f = fixture();
    await f.coordinator.check();
    answerServerUpdatePrompt('skip');
    await tick();
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason: 'version_skipped' });
    expect(f.ask).toHaveBeenCalledTimes(1);
    f.getLatest.mockResolvedValue('9999.1.2');
    expect(await f.coordinator.check()).toEqual({ status: 'available', update: { version: '9999.1.2' } });
  });

  it.each(['disabled', 'dev_mode'])('preserves %s policy without discovery', async (reason) => {
    const f = fixture();
    if (reason === 'disabled') settings.serverUpdateDisable = true;
    else vi.stubEnv('CORTEX_REPO', process.cwd());
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason });
    expect(f.getLatest).not.toHaveBeenCalled();
    expect(f.ask).not.toHaveBeenCalled();
  });

  it.each([
    [null, failed('bad_version')],
    ['', failed('bad_version')],
    ['not-a-version', failed('bad_version', 'not-a-version')],
  ])('reports failed/invalid lookup %s as bad_version, never current', async (value, expected) => {
    const f = fixture();
    f.getLatest.mockResolvedValue(value);
    expect(await f.coordinator.check()).toEqual(expected);
    expect(f.ask).not.toHaveBeenCalled();
  });

  it('catches discovery exceptions and permits retry', async () => {
    const f = fixture();
    f.getLatest.mockRejectedValueOnce(new TypeError('network down'));
    expect(await f.coordinator.check()).toEqual(failed('exception:TypeError', 'network down'));
    expect(await f.coordinator.check()).toEqual(available);
  });

  it('bounds a stalled lookup and never prompts on its late completion', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let resolve!: (version: string) => void;
    f.getLatest.mockImplementation(() => new Promise((done) => { resolve = done; }));
    let settled = false;
    const check = f.coordinator.check().finally(() => { settled = true; });
    // The npm lookup's own 15s timeout must win, so its stderr detail reaches the log.
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await check).toEqual(failed('timeout'));
    resolve('9999.1.1');
    await tick();
    expect(f.ask).not.toHaveBeenCalled();
  });

  it('reports persistence exceptions as errors before opening a prompt', async () => {
    const f = fixture();
    f.saveState.mockImplementation(() => { throw new Error('disk full'); });
    expect(await f.coordinator.check()).toEqual(failed('exception:Error', 'disk full'));
    expect(f.ask).not.toHaveBeenCalled();
  });

  it('settles a real wrapper fallback failure and retries chat on the next check', async () => {
    vi.useFakeTimers();
    const fallback = { ask: vi.fn().mockRejectedValueOnce(new Error('chat unavailable')).mockResolvedValueOnce('apply') };
    const f = fixture(fallback, 5);
    expect(await f.coordinator.check()).toEqual(available);
    const settled = vi.fn();
    void f.ask.mock.results[0].value.then(settled);
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toHaveBeenCalledWith(null);
    expect(getServerUpdateStatus()).toEqual({ state: 'idle', available: null });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
    expect(await f.coordinator.check()).toEqual(available);
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.getLatest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5);
    expect(fallback.ask).toHaveBeenCalledTimes(2);
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(getServerUpdateStatus().state).toBe('waiting');
  });

  it('contains asynchronous prompt failures rather than leaking a rejection', async () => {
    const f = fixture();
    f.ask.mockRejectedValue(new Error('prompt failed'));
    expect(await f.coordinator.check()).toEqual(failed('exception:Error', 'prompt failed'));
    await tick();
    expect(getServerUpdateStatus()).toMatchObject({ state: 'failed', error: 'prompt failed' });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
  });

  it('contains a prompt rejection arriving after discovery has returned', async () => {
    const f = fixture();
    let reject!: (error: Error) => void;
    f.ask.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    expect(await f.coordinator.check()).toEqual(available);
    reject(new Error('late prompt failure'));
    await tick();
    expect(getServerUpdateStatus()).toMatchObject({ state: 'failed', error: 'late prompt failure' });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
  });

  it('does not install if saving the consent decision fails', async () => {
    const f = fixture();
    await f.coordinator.check();
    f.saveState.mockImplementation(() => { throw new Error('disk full'); });
    answerServerUpdatePrompt('apply');
    await tick();
    expect(getServerUpdateStatus()).toMatchObject({ state: 'failed', error: 'disk full' });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
  });

  it('reports synchronous installation failures and allows retry', async () => {
    const f = fixture();
    f.installWhenIdle.mockImplementation(() => { throw new Error('spawn failed'); });
    await f.coordinator.check();
    answerServerUpdatePrompt('apply');
    await tick();
    expect(getServerUpdateStatus()).toMatchObject({ state: 'failed', error: 'spawn failed' });
    expect(await f.coordinator.check()).toEqual(available);
  });
});

describe('server auto-update', () => {
  const autoAvailable = { ...available, reason: 'auto_install' };
  beforeEach(() => { settings.serverAutoUpdate = true; });

  it('queues a newer release without prompting and blocks a second install', async () => {
    const f = fixture();
    expect(await f.coordinator.check()).toEqual(autoAvailable);
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(getServerUpdateStatus()).toEqual({ state: 'waiting', available: '9999.1.1', auto: true });
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason: 'update_in_progress' });
    reportServerUpdateInstalled();
    expect(getServerUpdateStatus()).toEqual({ state: 'restarting', available: '9999.1.1', auto: true });
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
  });

  it('retires a prompt left open from before auto-update was turned on', async () => {
    settings.serverAutoUpdate = false;
    const f = fixture();
    await f.coordinator.check();
    const answer = f.ask.mock.results[0].value;
    settings.serverAutoUpdate = true;
    expect(await f.coordinator.check()).toEqual(autoAvailable);
    expect(await answer).toBeNull();
    expect(answerServerUpdatePrompt('apply')).toBe(false);
    await tick();
    expect(f.installWhenIdle).toHaveBeenCalledTimes(1);
    expect(getServerUpdateStatus()).toEqual({ state: 'waiting', available: '9999.1.1', auto: true });
  });

  it('keeps a skipped version skipped', async () => {
    const f = fixture();
    f.saveState({ skippedVersion: '9999.1.1' });
    expect(await f.coordinator.check()).toEqual({ status: 'skipped', reason: 'version_skipped' });
    expect(f.installWhenIdle).not.toHaveBeenCalled();
  });

  it('reports a failed install start and retries on the next check', async () => {
    const f = fixture();
    f.installWhenIdle.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    expect(await f.coordinator.check()).toEqual(failed('exception:Error', 'spawn failed'));
    expect(getServerUpdateStatus()).toEqual({ state: 'failed', available: '9999.1.1', error: 'spawn failed' });
    expect(await f.coordinator.check()).toEqual(autoAvailable);
    expect(f.installWhenIdle).toHaveBeenCalledTimes(2);
  });
});

describe('default npm registry lookup', () => {
  const npmFailed = { ok: false, code: 1, signal: null, timedOut: false, stdout: '' } as const;

  function lookup(result: Partial<ExecResult>) {
    vi.mocked(runFile).mockResolvedValueOnce({ ...npmFailed, stderr: '', ...result } as ExecResult);
    const prompt = createUiUpdatePrompt({ ask: async () => null }, { fallbackMs: 600_000 });
    return createServerUpdateCoordinator({ prompt, installWhenIdle: vi.fn(), loadState: () => ({}), saveState: vi.fn() })
      .check();
  }

  it('reports the npm exit code with a redacted tail of its stderr', async () => {
    const stderr = [
      'npm verbose early line that falls outside the tail',
      'npm error code ECONNRESET',
      'npm error network request to https://registry.npmjs.org/@cortex-agent%2fserver failed, reason: socket hang up',
      'npm error network This is a problem related to network connectivity.',
      'npm error network In most cases you are behind a proxy or have bad network settings.',
      'npm error network',
      'npm error A complete log of this run can be found in: /Users/someone/.npm/_logs/debug-0.log',
    ].join('\n');
    const result = await lookup({ stderr });
    expect(result).toMatchObject({ status: 'error', reason: 'check_failed', failure: 'npm_exit:1' });
    expect(result.detail).toContain('npm error code ECONNRESET');
    expect(result.detail).toContain('https://<host>/@cortex-agent%2fserver');
    expect(result.detail).not.toContain('early line');
    expect(result.detail).not.toContain('/Users/someone');
  });

  it('reports a killed npm by its signal', async () => {
    expect(await lookup({ code: null, signal: 'SIGKILL' })).toEqual(failed('npm_exit:SIGKILL'));
  });

  it('reports the runner timeout as a timeout', async () => {
    expect(await lookup({ code: null, signal: 'SIGTERM', timedOut: true })).toEqual(failed('timeout'));
  });

  it('reports npm that could not start', async () => {
    expect(await lookup({ code: null, error: 'spawn npm ENOENT' })).toEqual(failed('npm_spawn', 'spawn npm ENOENT'));
  });

  it('reports unexpected output as a bad version', async () => {
    expect(await lookup({ ok: true, code: 0, stdout: 'npm warn config ignored\n' }))
      .toEqual(failed('bad_version', 'npm warn config ignored'));
  });

  it('reads the published version on success', async () => {
    expect(await lookup({ ok: true, code: 0, stdout: '9999.1.1\n' })).toEqual(available);
  });
});
