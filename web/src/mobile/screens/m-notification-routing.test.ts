import { describe, expect, it, vi } from 'vitest';
import { notificationTargetId, resolveNotificationRoute, sessionPathId } from './m-notification-routing';

const lookups = () => ({
  session: vi.fn(async (id: string) => (id === 'session/with?#' ? { sessionId: id, projectId: 'actual-project' } : null)),
  approvals: vi.fn(async () => [{ id: 'approval/with?#', projectId: 'other-project' }]),
});

describe('mobile notification target validation', () => {
  it('reads back only the session a mobile route actually shows', () => {
    expect(sessionPathId(`/m/session/${encodeURIComponent('session/with?#')}`)).toBe('session/with?#');
    ['/m/sessions', '/m/session/', '/m/session/one/detail', '/m/project', '/m/session/%E0%A4%A'].forEach((path) => {
      expect(sessionPathId(path)).toBeNull();
    });
  });

  it.each([undefined, null, {}, [], '', ' ', 'a\n', '\ud800', 'x'.repeat(513)])('rejects invalid target %j', (value) => {
    expect(notificationTargetId(value)).toBeUndefined();
  });

  it('uses authoritative project scope and encodes path/query targets', async () => {
    const lookup = lookups();
    expect(await resolveNotificationRoute({ kind: 'session', sessionId: 'session/with?#', projectId: 'forged' }, lookup))
      .toEqual({ path: '/m/session/session%2Fwith%3F%23', projectId: 'actual-project' });
    expect(await resolveNotificationRoute({ kind: 'approvals', approvalId: 'approval/with?#' }, lookup))
      .toEqual({ path: '/m/approvals?approvalId=approval%2Fwith%3F%23', projectId: 'other-project' });
  });

  it('opens an agenda reminder on its item, or the agenda when the item id is unusable', async () => {
    const lookup = lookups();
    expect(await resolveNotificationRoute({ kind: 'agenda', itemId: 'ag_1', occurrence: '2026-12-14', projectId: 'forged' }, lookup))
      .toEqual({ path: '/m/agenda?item=ag_1&occurrence=2026-12-14' });
    expect(await resolveNotificationRoute({ kind: 'agenda', itemId: '\u0000' }, lookup)).toEqual({ path: '/m/agenda' });
    expect(lookup.session).not.toHaveBeenCalled();
  });

  it('routes unknown and deleted targets to their safe lists', async () => {
    const lookup = lookups();
    expect(await resolveNotificationRoute({ kind: 'javascript:alert(1)' }, lookup)).toEqual({ path: '/m/sessions' });
    expect(await resolveNotificationRoute({ kind: 'approvals', approvalId: 'deleted' }, lookup)).toEqual({ path: '/m/approvals' });
    expect(await resolveNotificationRoute({ kind: 'session', sessionId: '\ud800' }, lookup)).toEqual({ path: '/m/sessions' });
    expect(await resolveNotificationRoute({ kind: 'session', sessionId: 'deleted' }, lookup)).toEqual({ path: '/m/sessions' });
    expect(lookup.session).toHaveBeenCalledTimes(1);
  });

  it('opens valid targets without a project when lookups are offline', async () => {
    const lookup = lookups();
    lookup.session.mockRejectedValue(new Error('offline'));
    lookup.approvals.mockRejectedValue(new Error('offline'));
    expect(await resolveNotificationRoute({ sessionId: 'session/with?#' }, lookup))
      .toEqual({ path: '/m/session/session%2Fwith%3F%23' });
    expect(await resolveNotificationRoute({ kind: 'approvals', approvalId: 'approval/with?#' }, lookup))
      .toEqual({ path: '/m/approvals?approvalId=approval%2Fwith%3F%23' });
  });
});
