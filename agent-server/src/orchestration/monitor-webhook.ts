// `/webhook/monitor`: the daemon side of monitor_start / monitor_stop. The MCP server is a separate
// process (or, for PI, has no monitor loop of its own), so both tools proxy here.

import { sessionStore } from '@store/session-registry-repo.js';
import { productionMonitorDeps, startMonitor, stopMonitor, type MonitorServiceDeps } from './monitor-service.js';

export interface MonitorWebhookReply {
  success: boolean;
  data?: unknown;
  error?: string;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function channelFor(data: Record<string, any>): Promise<string | null> {
  if (str(data.channel)) return str(data.channel);
  const record = await sessionStore.getById(str(data.sessionId));
  return record?.channel ?? null;
}

async function startOp(data: Record<string, any>, deps: MonitorServiceDeps): Promise<unknown> {
  const channel = await channelFor(data);
  if (!channel) throw new Error('cannot resolve a channel for this session');
  const m = await startMonitor({
    command: str(data.command),
    label: str(data.label),
    owner: { sessionId: str(data.sessionId), channel, project: str(data.project) || null },
    device: str(data.device) || null,
    cwd: str(data.cwd) || null,
    timeoutMinutes: data.timeoutMinutes,
    maxWakes: data.maxWakes,
  }, deps);
  return { id: m.id, expires_at: new Date(m.expiresAt).toISOString(), max_wakes: m.maxWakes };
}

export async function handleMonitorWebhook(
  data: Record<string, any>,
  deps: MonitorServiceDeps = productionMonitorDeps,
): Promise<MonitorWebhookReply> {
  if (!str(data.sessionId)) return { success: false, error: 'no session id: monitors need a session to wake' };
  try {
    if (data.action === 'start') return { success: true, data: await startOp(data, deps) };
    if (data.action === 'stop') return { success: true, data: await stopMonitor(str(data.id), str(data.sessionId), deps) };
    return { success: false, error: `unknown action: ${String(data.action)}` };
  } catch (e) {
    return { success: false, error: (e as Error).message };
  }
}
