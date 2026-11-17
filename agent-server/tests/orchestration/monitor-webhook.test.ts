import { describe, expect, test } from 'vitest';
import type { MonitorRecord } from '../../src/store/monitor-repo.js';
import { handleMonitorWebhook } from '../../src/orchestration/monitor-webhook.js';
import type { MonitorServiceDeps } from '../../src/orchestration/monitor-service.js';

function deps(): { deps: MonitorServiceDeps; store: Map<string, MonitorRecord> } {
  const store = new Map<string, MonitorRecord>();
  return {
    store,
    deps: {
      repo: {
        get: async (id) => store.get(id) ?? null,
        list: async () => [...store.values()],
        put: async (m) => { store.set(m.id, m); },
        replace: async (m) => store.has(m.id) && Boolean(store.set(m.id, m)),
        remove: async (id) => store.delete(id),
      },
      shell: async (_device, script) => (script.includes('nohup') ? '777\n' : ''),
      deliver: async () => {},
      isDeviceOnline: () => true,
      now: () => 0,
      newId: () => 'mon_00aa',
    },
  };
}

describe('handleMonitorWebhook', () => {
  test('start registers a monitor owned by the calling session and channel', async () => {
    const h = deps();
    const reply = await handleMonitorWebhook({
      action: 'start', sessionId: 's1', channel: 'web:s1', project: 'p', command: 'tail -F x', label: 'x',
      cwd: '/w', timeoutMinutes: 5,
    }, h.deps);
    expect(reply).toEqual({ success: true, data: { id: 'mon_00aa', expires_at: new Date(300_000).toISOString(), max_wakes: 20 } });
    expect(h.store.get('mon_00aa')?.owner).toEqual({ sessionId: 's1', channel: 'web:s1', project: 'p' });
  });

  test('stop, missing session and unknown actions', async () => {
    const h = deps();
    await handleMonitorWebhook({ action: 'start', sessionId: 's1', channel: 'c', command: 'c', label: 'l' }, h.deps);
    expect(await handleMonitorWebhook({ action: 'stop', sessionId: 's1', id: 'mon_00aa' }, h.deps))
      .toEqual({ success: true, data: { id: 'mon_00aa', stopped: true } });
    expect((await handleMonitorWebhook({ action: 'start' }, h.deps)).success).toBe(false);
    expect(await handleMonitorWebhook({ action: 'nope', sessionId: 's1' }, h.deps))
      .toEqual({ success: false, error: 'unknown action: nope' });
  });
});
