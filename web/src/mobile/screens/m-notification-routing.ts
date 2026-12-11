export interface NotificationRoute { path: string; projectId?: string }
interface SessionTarget { sessionId: string; projectId: string | null }
interface ApprovalTarget { id: string; projectId: string | null }
export interface NotificationLookups {
  /** The session with this id, null when there is none. */
  session: (sessionId: string) => Promise<SessionTarget | null>;
  approvals: () => Promise<ApprovalTarget[]>;
}

const SESSION_PATH = /^\/m\/session\/([^/]+)$/;

/** The session a mobile route puts on screen, or null for any other screen. */
export function sessionPathId(pathname: string): string | null {
  const match = SESSION_PATH.exec(pathname);
  if (!match) return null;
  try { return notificationTargetId(decodeURIComponent(match[1])) ?? null; } catch { return null; }
}

export function notificationTargetId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  // Reject lone surrogates before encodeURIComponent can throw.
  try { encodeURIComponent(value); return value; } catch { return undefined; }
}

async function sessionRoute(data: Record<string, unknown>, lookup: NotificationLookups): Promise<NotificationRoute> {
  const id = notificationTargetId(data.sessionId);
  if (!id) return { path: '/m/sessions' };
  const path = `/m/session/${encodeURIComponent(id)}`;
  const session = await lookup.session(id).catch(() => undefined);
  if (session === undefined) return { path };
  if (!session) return { path: '/m/sessions' };
  return { path, projectId: session.projectId ?? undefined };
}

async function approvalRoute(data: Record<string, unknown>, lookup: NotificationLookups): Promise<NotificationRoute> {
  const id = notificationTargetId(data.approvalId);
  if (!id) return { path: '/m/approvals' };
  const path = `/m/approvals?approvalId=${encodeURIComponent(id)}`;
  const approvals = await lookup.approvals().catch(() => null);
  if (!approvals) return { path };
  const approval = approvals.find((entry) => entry.id === id);
  if (!approval) return { path: '/m/approvals' };
  return { path, projectId: approval.projectId ?? undefined };
}

/** The agenda screen opened on one item (and occurrence). */
export function agendaItemPath(itemId: string, occurrence?: string): string {
  const query = new URLSearchParams({ item: itemId });
  if (occurrence) query.set('occurrence', occurrence);
  return `/m/agenda?${query.toString()}`;
}

/** An agenda reminder opens the agenda on its item. */
function agendaRoute(data: Record<string, unknown>): NotificationRoute {
  const itemId = notificationTargetId(data.itemId);
  return { path: itemId ? agendaItemPath(itemId, notificationTargetId(data.occurrence)) : '/m/agenda' };
}

export async function resolveNotificationRoute(
  data: Record<string, unknown>, lookup: NotificationLookups,
): Promise<NotificationRoute> {
  const kind = data.kind ?? (data.sessionId ? 'session' : 'sessions');
  if (kind === 'session') return sessionRoute(data, lookup);
  if (kind === 'approvals') return approvalRoute(data, lookup);
  if (kind === 'agenda') return agendaRoute(data);
  return { path: '/m/sessions' };
}
