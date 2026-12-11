import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseNotificationFeedOptions } from '@/features/notifications/useNotificationFeed';
import type { NotificationItem } from '@/features/notifications/notification-vm';
import type { ToastInput } from '@/design';
import type { OsActionHandler } from '@/features/notifications/os-notify';

const h = vi.hoisted(() => ({
  pathname: '/m/project', feed: null as UseNotificationFeedOptions | null,
  toasts: [] as ToastInput[], action: null as OsActionHandler | null,
  navigate: vi.fn(), project: vi.fn(), dismiss: vi.fn(), lifecycle: vi.fn(),
  send: vi.fn(async () => true), cleanup: vi.fn(), sessions: vi.fn(), approvals: vi.fn(),
  status: vi.fn(), visible: vi.fn(), owned: vi.fn(() => false),
}));
vi.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: h.pathname }), useNavigate: () => h.navigate }));
vi.mock('@/i18n', () => ({ useLang: () => 'zh', useLangOptional: () => 'zh', useVocabOptional: () => ({ notificationOpenAction: '打开 Cortex' }) }));
vi.mock('@/lib/native-bridge', () => ({ mobileNotificationStatus: h.status, setNativeVisibleSession: h.visible }));
vi.mock('@/lib/trpc', () => {
  // `sessions.get` answered from the harness's list of the server's sessions.
  const get = async ({ sessionId }: { sessionId: string }) => {
    const rows = (await h.sessions()) as Array<{ sessionId: string }>;
    const row = rows.find((s) => s.sessionId === sessionId);
    return row ? { origin: 'direct', ...row } : null;
  };
  const client = { sessions: { get: { query: get } }, approvals: { list: { query: h.approvals } } };
  return { useTRPCClient: () => client };
});
vi.mock('@/features/projects/CurrentProjectProvider', () => ({ useCurrentProject: () => ({ setCurrentProject: h.project }) }));
vi.mock('@/features/notifications/mobile-notifications', () => ({
  useMobileNotificationLifecycle: h.lifecycle, nativeCompletionNotifications: h.owned,
}));
vi.mock('@/features/notifications/useNotificationFeed', () => ({
  useNotificationFeed: (options: UseNotificationFeedOptions) => { h.feed = options; },
}));
vi.mock('@/design', () => ({
  useToast: () => ({ toast: (input: ToastInput) => { h.toasts.push(input); return 'toast-0'; }, dismiss: h.dismiss, items: [] }),
}));
vi.mock('@/features/notifications/os-notify', () => ({
  sendOsNotification: h.send,
  osNotificationSpec: (item: NotificationItem) => ({ title: item.title, body: item.meta }),
  onOsNotificationAction: async (callback: OsActionHandler) => { h.action = callback; return h.cleanup; },
}));
vi.mock('./MNotificationToaster', () => ({ MNotificationBanners: () => null }));
import { MNotificationMount } from './MNotificationMount';

function item(): NotificationItem {
  return { id: 'n1', level: 'info', title: 'Inbox', meta: 'Done', ts: '', sessionId: 's1', projectId: 'atlas' };
}
let mounted: ReactTestRenderer;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('__CORTEX_MOBILE__', true);
  h.pathname = '/m/project';
  h.toasts = [];
  h.status.mockResolvedValue({ scope: 'current' });
  h.sessions.mockResolvedValue([{ sessionId: 's1', projectId: 'atlas' }, { sessionId: 's/2?#', projectId: 'orion' }]);
  h.approvals.mockResolvedValue([{ id: 'apr/2?', projectId: 'other-project' }]);
  h.owned.mockReturnValue(false);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  await act(async () => { mounted = create(<MNotificationMount />); });
});
afterEach(() => { act(() => mounted.unmount()); vi.unstubAllGlobals(); });

describe('mobile notification delivery', () => {
  it('reconciles native lifecycle and suppresses only visible active sessions', async () => {
    expect(h.lifecycle).toHaveBeenCalledWith('zh');
    expect(h.feed?.isSessionOpen('s1')).toBe(false);
    const pendingDeliveryPredicate = h.feed?.isSessionOpen;
    h.pathname = '/m/session/s1';
    act(() => mounted.update(<MNotificationMount />));
    expect(h.feed?.isSessionOpen('s1')).toBe(true);
    expect(pendingDeliveryPredicate?.('s1')).toBe(true);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }));
    expect(h.feed?.isSessionOpen('s1')).toBe(false);
    await expect(h.feed?.externalDelivery?.(item())).resolves.toBe(true);
    expect(h.send).toHaveBeenCalledWith({ title: 'Inbox', body: 'Done' }, { kind: 'session', sessionId: 's1', projectId: 'atlas' });
  });

  it('sets authoritative project before an encoded session route for warm/cold callbacks', async () => {
    await act(async () => { await h.action?.({ kind: 'session', sessionId: 's/2?#', projectId: 'wrong', scope: 'current' }); });
    expect(h.project).toHaveBeenCalledWith('orion');
    expect(h.navigate).toHaveBeenCalledWith('/m/session/s%2F2%3F%23');
    expect(h.project.mock.invocationCallOrder[0]).toBeLessThan(h.navigate.mock.invocationCallOrder[0]);
  });

  it('routes cross-project approvals and sessions summary without inventing a session', async () => {
    await act(async () => { await h.action?.({ kind: 'approvals', approvalId: 'apr/2?', scope: 'current' }); });
    expect(h.project).toHaveBeenCalledWith('other-project');
    expect(h.navigate).toHaveBeenLastCalledWith('/m/approvals?approvalId=apr%2F2%3F');
    await act(async () => { await h.action?.({ kind: 'sessions', scope: 'current' }); });
    expect(h.navigate).toHaveBeenLastCalledWith('/m/sessions');
    expect(h.sessions).not.toHaveBeenCalled();
  });

  it('falls back for deleted or malformed targets and accepts legacy reply extras', async () => {
    await act(async () => { await h.action?.({ kind: 'session', sessionId: 'deleted' }); });
    expect(h.navigate).toHaveBeenLastCalledWith('/m/sessions');
    await act(async () => { await h.action?.({ kind: 'approvals', approvalId: {} }); });
    expect(h.navigate).toHaveBeenLastCalledWith('/m/approvals');
    await act(async () => { await h.action?.({ sessionId: 's1', projectId: 'atlas' }); });
    expect(h.navigate).toHaveBeenLastCalledWith('/m/session/s1');
  });

  it('ignores wrong-server actions and actions completing after unmount', async () => {
    await act(async () => { await h.action?.({ kind: 'sessions', scope: 'old' }); });
    expect(h.navigate).not.toHaveBeenCalled();
    let resolve!: (value: unknown[]) => void;
    h.sessions.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const pending = h.action?.({ kind: 'session', sessionId: 's1', scope: 'current' });
    act(() => mounted.unmount());
    resolve([{ sessionId: 's1', projectId: 'atlas' }]);
    await pending;
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.cleanup).toHaveBeenCalledOnce();
  });

  it('leaves a session turn to the native service once it owns completions', async () => {
    h.owned.mockReturnValue(true);
    await expect(h.feed?.externalDelivery?.(item())).resolves.toBe(true);
    expect(h.send).not.toHaveBeenCalled();
    const notice = { ...item(), id: 'n2', sessionId: '', projectId: null };
    await expect(h.feed?.externalDelivery?.(notice)).resolves.toBe(true);
    expect(h.send).toHaveBeenCalledWith({ title: 'Inbox', body: 'Done' }, { kind: 'sessions' });
  });

  it('tells the native service which session is on screen and clears it when hidden', () => {
    expect(h.visible).toHaveBeenLastCalledWith(null);
    h.pathname = '/m/session/s%2F2%3F%23';
    act(() => mounted.update(<MNotificationMount />));
    expect(h.visible).toHaveBeenLastCalledWith('s/2?#');
    act(() => {
      (document as unknown as { visibilityState: string }).visibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(h.visible).toHaveBeenLastCalledWith(null);
    act(() => mounted.unmount());
    expect(h.visible).toHaveBeenLastCalledWith(null);
  });

  it('uses the browser adapter in mobile browser layout without Android lifecycle calls', async () => {
    act(() => mounted.unmount());
    vi.clearAllMocks();
    vi.stubGlobal('__CORTEX_MOBILE__', false);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { focus: vi.fn() }));
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => false });
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('localStorage', { getItem: () => null });
    let click: (() => void) | null = null;
    vi.stubGlobal('Notification', class {
      static permission = 'granted';
      onshow: (() => void) | null = null;
      constructor() { queueMicrotask(() => this.onshow?.()); }
      set onclick(handler: (() => void) | null) { click = handler; }
      close() {}
    });
    h.pathname = '/m/session/s1';
    await act(async () => { mounted = create(<MNotificationMount />); });
    expect(h.feed?.isSessionOpen('s1')).toBe(false);
    await expect(h.feed?.externalDelivery?.(item())).resolves.toBe(true);
    await act(async () => { (click as (() => void) | null)?.(); });
    expect(h.navigate).toHaveBeenCalledWith('/m/session/s1');
    expect(h.project).toHaveBeenCalledWith('atlas');
    expect(h.lifecycle).not.toHaveBeenCalled();
    expect(h.visible).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('publishes an in-app reply onto the shared queue and routes when activated', () => {
    act(() => h.feed?.publish(item()));
    act(() => h.toasts[0].onActivate?.());
    expect(h.navigate).toHaveBeenCalledWith('/m/session/s1');
  });
});
