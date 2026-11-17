import { describe, expect, test } from 'vitest';
import type { MonitorRecord } from '../../../src/store/monitor-repo.js';
import { buildEndNotice, buildEventNotice } from '../../../src/domain/monitors/notice.js';

function record(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: 'mon_ab12', label: 'train', command: 'tail -F log', device: null, cwd: '/tmp',
    owner: { sessionId: 's1', channel: 'web:s1', project: null },
    createdAt: 0, expiresAt: Date.UTC(2026, 0, 1, 18, 30), maxWakes: 20,
    offset: 0, pending: ['epoch 1 loss 0.5', 'epoch 2 loss 0.4'], omitted: 0, pendingSince: 0,
    wakes: 2, lastWakeAt: null, lastReadAt: null, readFailingSince: null, end: null,
    ...overrides,
  };
}

describe('buildEventNotice', () => {
  test('summary line first, output framed as data, then how to stop it', () => {
    const text = buildEventNotice(record());
    const lines = text.split('\n');
    expect(lines[0]).toBe('<system-reminder>');
    expect(lines[1]).toBe('[Monitor] "train" (mon_ab12): 2 new lines.');
    expect(text).toContain('<monitor-output>\nepoch 1 loss 0.5\nepoch 2 loss 0.4\n</monitor-output>');
    expect(text).toContain('Wake 3 of 20.');
    expect(text).toContain('monitor_stop("mon_ab12")');
    expect(lines.at(-1)).toBe('</system-reminder>');
  });

  test('marks omitted lines after the head and counts them in the total', () => {
    const pending = Array.from({ length: 8 }, (_, i) => `l${i}`);
    const text = buildEventNotice(record({ pending, omitted: 40 }));
    expect(text).toContain('48 new lines');
    expect(text).toContain('l4\n… 40 lines omitted …\nl5');
  });
});

describe('buildEndNotice', () => {
  test('exit with stderr shows the reason, remaining lines and the stderr tail', () => {
    const text = buildEndNotice(record({
      end: { reason: 'exit', detail: 'the command exited with code 2', stderr: 'Traceback\nKeyError' },
    }));
    expect(text.split('\n')[1]).toBe('[Monitor] "train" (mon_ab12) ended: the command exited with code 2.');
    expect(text).toContain('<monitor-output>\nepoch 1 loss 0.5');
    expect(text).toContain('<monitor-stderr>\nTraceback\nKeyError\n</monitor-stderr>');
  });

  test('expiry with nothing pending suggests starting a new monitor', () => {
    const text = buildEndNotice(record({ pending: [], end: { reason: 'expired', detail: 'it reached its 1h deadline' } }));
    expect(text).not.toContain('<monitor-output>');
    expect(text).toContain('Start a new monitor if you still need the watch.');
  });

  test('an unreachable device asks for a direct check', () => {
    const text = buildEndNotice(record({
      pending: [], device: 'lab', end: { reason: 'unreachable', detail: 'device lab has been unreachable since 14:02' },
    }));
    expect(text).toContain('ended: device lab has been unreachable since 14:02.');
    expect(text).toContain('Check it directly');
  });
});
