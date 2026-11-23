import type { MonitorRecord } from '@store/monitor-repo.js';
import { ownsWaitpoint } from '@domain/waitpoints/view.js';
import type { MonitorInfo, QueryParams, UiServiceDeps } from '../types.js';

function toMonitorInfo(m: MonitorRecord): MonitorInfo {
  return {
    id: m.id,
    label: m.label,
    command: m.command,
    device: m.device,
    createdAt: m.createdAt,
    expiresAt: m.expiresAt,
    wakes: m.wakes,
    maxWakes: m.maxWakes,
    lastWakeAt: m.lastWakeAt,
    unreachableSince: m.readFailingSince,
    ending: m.end !== null,
  };
}

export async function handleMonitorsList(
  deps: UiServiceDeps,
  params: QueryParams<'monitors.list'>,
): Promise<MonitorInfo[]> {
  const sessionId = String(params.sessionId || '');
  if (!sessionId || !deps.monitorRegistry) return [];
  const record = await deps.sessionStore.getById(sessionId);
  const channel: string | null = record?.channel ?? null;
  const mine = (await deps.monitorRegistry.list()).filter((m) => ownsWaitpoint(m, sessionId, channel));
  mine.sort((a, b) => a.expiresAt - b.expiresAt);
  return mine.map(toMonitorInfo);
}
