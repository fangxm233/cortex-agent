import { beforeEach, describe, expect, test } from 'vitest';
import type { MonitorRecord } from '../../src/store/monitor-repo.js';
import {
  advanceMonitor, cancelMonitor, startMonitor, stopMonitor, stopMonitorsForSessions, tickMonitors, type MonitorServiceDeps,
} from '../../src/orchestration/monitor-service.js';
import { BATCH_MS, DEVICE_READ_MS, LOCAL_READ_MS, MIN_GAP_MS, UNREACHABLE_MS } from '../../src/domain/monitors/policy.js';

/** A command's observable state, as the read script would report it. */
interface FakeProc { out: string; exit: string; alive: boolean; err: string }

function harness() {
  const store = new Map<string, MonitorRecord>();
  const proc: FakeProc = { out: '', exit: '', alive: true, err: '' };
  const delivered: Array<{ channel: string; text: string }> = [];
  const scripts: Array<{ device: string | null; script: string }> = [];
  const state = { now: 1_000_000, online: true, deliverFails: false, ids: 0 };
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const deps: MonitorServiceDeps = {
    repo: {
      get: async (id) => structuredClone(store.get(id) ?? null),
      list: async () => [...store.values()].map((m) => structuredClone(m)),
      put: async (m) => { store.set(m.id, structuredClone(m)); },
      replace: async (m) => (store.has(m.id) ? (store.set(m.id, structuredClone(m)), true) : false),
      remove: async (id) => store.delete(id),
    },
    shell: async (device, script) => {
      scripts.push({ device, script });
      if (script.includes('nohup')) return '4242\n';
      const offset = /tail -c \+(\d+)/.exec(script);
      if (!offset) return '';
      const out = Buffer.from(proc.out).subarray(Number(offset[1]) - 1).toString();
      return `exit=${proc.exit}\nalive=${proc.alive ? 1 : 0}\nerr=${b64(proc.err)}\nout=${b64(out)}\n`;
    },
    deliver: async (channel, text) => {
      if (state.deliverFails) throw new Error('rebuild hold');
      delivered.push({ channel, text });
    },
    isDeviceOnline: () => state.online,
    now: () => state.now,
    newId: () => `mon_${(++state.ids).toString(16).padStart(4, '0')}`,
  };
  const tickAt = async (ms: number) => { state.now += ms; await tickMonitors(deps); };
  const cleanups = () => scripts.filter((s) => s.script.includes('rmdir')).length;
  return { store, proc, delivered, scripts, state, deps, tickAt, cleanups };
}

const owner = { sessionId: 's1', channel: 'web:s1', project: null };
const input = { command: 'tail -n0 -F log', label: 'train', owner, device: null, cwd: '/work' };

let h: ReturnType<typeof harness>;
beforeEach(() => { h = harness(); });

describe('startMonitor', () => {
  test('launches the command in the session cwd and registers the monitor', async () => {
    const m = await startMonitor(input, h.deps);
    expect(m.id).toBe('mon_0001');
    expect(m.expiresAt - m.createdAt).toBe(60 * 60_000);
    expect(m.maxWakes).toBe(20);
    expect(h.scripts[0].script).toContain(Buffer.from('/work').toString('base64'));
    expect(h.store.has('mon_0001')).toBe(true);
  });

  test('refuses a disconnected device and empty input', async () => {
    h.state.online = false;
    await expect(startMonitor({ ...input, device: 'lab' }, h.deps)).rejects.toThrow(/not connected/);
    await expect(startMonitor({ ...input, command: ' ' }, h.deps)).rejects.toThrow(/required/);
    expect(h.store.size).toBe(0);
  });
});

describe('wakes', () => {
  test('a burst becomes one wake after the batch window, the next waits out the gap', async () => {
    await startMonitor(input, h.deps);
    h.proc.out = 'ERROR a\nERROR b\n';
    await h.tickAt(LOCAL_READ_MS);
    expect(h.delivered).toHaveLength(0);
    await h.tickAt(BATCH_MS);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].channel).toBe('web:s1');
    expect(h.delivered[0].text).toContain('ERROR a\nERROR b');
    h.proc.out += 'ERROR c\n';
    await h.tickAt(LOCAL_READ_MS + BATCH_MS);
    expect(h.delivered).toHaveLength(1);
    await h.tickAt(MIN_GAP_MS);
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[1].text).toContain('ERROR c');
    expect(h.delivered[1].text).not.toContain('ERROR a');
  });

  test('a refused delivery keeps the lines and retries', async () => {
    await startMonitor(input, h.deps);
    h.proc.out = 'x\n';
    h.state.deliverFails = true;
    await h.tickAt(LOCAL_READ_MS);
    await h.tickAt(BATCH_MS);
    expect(h.delivered).toHaveLength(0);
    h.state.deliverFails = false;
    await h.tickAt(LOCAL_READ_MS);
    expect(h.delivered).toHaveLength(1);
    expect(h.store.get('mon_0001')?.wakes).toBe(1);
  });

  test('the read offset persists, so a restarted server resumes where it stopped', async () => {
    await startMonitor(input, h.deps);
    h.proc.out = 'one\n';
    await h.tickAt(LOCAL_READ_MS);
    expect(h.store.get('mon_0001')?.offset).toBe(4);
    h.proc.out += 'two\n';
    await h.tickAt(LOCAL_READ_MS);
    expect(h.scripts.at(-1)?.script).toContain('tail -c +5');
  });
});

describe('ending', () => {
  test('exit: final wake carries the remaining lines and stderr, then cleanup and removal', async () => {
    await startMonitor(input, h.deps);
    Object.assign(h.proc, { out: 'last words', exit: '1', alive: false, err: 'Traceback' });
    await h.tickAt(LOCAL_READ_MS);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toContain('ended: the command exited with code 1.');
    expect(h.delivered[0].text).toContain('last words');
    expect(h.delivered[0].text).toContain('Traceback');
    expect(h.cleanups()).toBe(1);
    expect(h.store.size).toBe(0);
  });

  test('cap: the wake that reaches max_wakes is the final one and stops the command', async () => {
    await startMonitor({ ...input, maxWakes: 2 }, h.deps);
    h.proc.out = 'a\n';
    await h.tickAt(LOCAL_READ_MS);
    await h.tickAt(BATCH_MS);
    expect(h.delivered).toHaveLength(1);
    h.proc.out += 'b\n';
    await h.tickAt(MIN_GAP_MS);
    await h.tickAt(BATCH_MS);
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[1].text).toContain('ended: it reached its limit of 2 wakes.');
    expect(h.delivered[1].text).toContain('\nb\n');
    expect(h.cleanups()).toBe(1);
    expect(h.store.size).toBe(0);
  });

  test('expiry with no output sends one notice', async () => {
    await startMonitor({ ...input, timeoutMinutes: 1 }, h.deps);
    await h.tickAt(60_000);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toContain('ended: it reached its 1m deadline.');
    expect(h.cleanups()).toBe(1);
  });

  test('a device unreachable for UNREACHABLE_MS ends the monitor once', async () => {
    await startMonitor({ ...input, device: 'lab' }, h.deps);
    h.state.online = false;
    await h.tickAt(DEVICE_READ_MS);
    await h.tickAt(UNREACHABLE_MS - 1);
    expect(h.delivered).toHaveLength(0);
    await h.tickAt(DEVICE_READ_MS);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toMatch(/ended: device lab has been unreachable since \d\d:\d\d\./);
    expect(h.store.size).toBe(0);
    await h.tickAt(DEVICE_READ_MS);
    expect(h.delivered).toHaveLength(1);
  });
});

describe('stopping', () => {
  test('monitor_stop sends no wake, cleans up, and rejects other sessions', async () => {
    const m = await startMonitor(input, h.deps);
    await expect(stopMonitor(m.id, 'other', h.deps)).rejects.toThrow(/unknown monitor/);
    await expect(stopMonitor('mon_ffff', 's1', h.deps)).rejects.toThrow(/mon_0001/);
    await stopMonitor(m.id, 's1', h.deps);
    expect(h.store.size).toBe(0);
    expect(h.cleanups()).toBe(1);
    await h.tickAt(MIN_GAP_MS);
    expect(h.delivered).toHaveLength(0);
  });

  test('a stop racing a tick wins: the stale record is not written back', async () => {
    const m = await startMonitor(input, h.deps);
    const stale = structuredClone(h.store.get(m.id)!);
    await stopMonitor(m.id, 's1', h.deps);
    h.proc.out = 'late\n';
    h.state.now += LOCAL_READ_MS + BATCH_MS;
    await advanceMonitor(stale, h.deps);
    expect(h.store.size).toBe(0);
    expect(h.delivered).toHaveLength(0);
  });

  test('cancelMonitor ends any session\'s monitor without a wake', async () => {
    const m = await startMonitor(input, h.deps);
    expect(await cancelMonitor(m.id, h.deps)).toBe(true);
    expect(await cancelMonitor(m.id, h.deps)).toBe(false);
    expect(h.store.size).toBe(0);
    expect(h.cleanups()).toBe(1);
    await h.tickAt(MIN_GAP_MS);
    expect(h.delivered).toHaveLength(0);
  });

  test('deleting sessions stops their monitors', async () => {
    await startMonitor(input, h.deps);
    await startMonitor({ ...input, owner: { ...owner, sessionId: 's2' } }, h.deps);
    expect(await stopMonitorsForSessions(['s1'], h.deps)).toBe(1);
    expect([...h.store.values()].map((m) => m.owner.sessionId)).toEqual(['s2']);
  });
});


test('a failed monitor batch retries its persisted id before reading newer output', async () => {
  await startMonitor(input, h.deps);
  h.proc.out = 'first\n';
  await h.tickAt(LOCAL_READ_MS);
  const attempts: Array<{ id?: string; text: string }> = [];
  h.deps.deliver = async (_channel, text, _tag, id) => {
    attempts.push({ id, text });
    throw new Error('durable handoff failed');
  };
  await h.tickAt(BATCH_MS);
  expect(h.store.get('mon_0001')?.wakes).toBe(0);
  h.proc.out += 'second\n';
  h.deps.deliver = async (_channel, text, _tag, id) => { attempts.push({ id, text }); };
  // A fresh dependency object sees only the persisted record, just like boot.
  await tickMonitors({ ...h.deps, now: () => h.state.now + LOCAL_READ_MS });
  expect(attempts[0].id).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(h.store.get('mon_0001')?.offset).toBe(6);
  await h.tickAt(MIN_GAP_MS);
  await h.tickAt(BATCH_MS);
  expect(attempts).toHaveLength(3);
  expect(attempts[2].id).not.toBe(attempts[0].id);
  expect(attempts[2].text).toContain('second');
  expect(attempts[2].text).not.toContain('first');
});

test('an ended monitor is removed only after successful handoff of its stable end identity', async () => {
  await startMonitor(input, h.deps);
  Object.assign(h.proc, { out: 'last', exit: '0', alive: false });
  const ids: Array<string | undefined> = [];
  h.deps.deliver = async (_channel, _text, _tag, id) => {
    ids.push(id);
    expect(h.store.has('mon_0001')).toBe(true);
    throw new Error('no adapter');
  };
  await h.tickAt(LOCAL_READ_MS);
  expect(h.store.has('mon_0001')).toBe(true);
  h.deps.deliver = async (_channel, _text, _tag, id) => { ids.push(id); };
  await h.tickAt(LOCAL_READ_MS);
  expect(ids[0]).toMatch(/end:exit/);
  expect(ids[1]).toBe(ids[0]);
  expect(h.store.size).toBe(0);
});
