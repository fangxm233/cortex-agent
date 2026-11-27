import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolveSpawnCwd } from '@core/paths.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import type { EngineSpec } from '../types.js';
import { claudeRouteIdentity } from './spawn-args.js';

const TAIL_BYTES = 512 * 1024;

// A keep-warm refresh reads the cached prefix through a fork that never writes the transcript, so
// the transcript alone says the cache went cold earlier than it did. In memory only: a restart
// loses it, and the worst case is one cold-resume clearing that a warm cache did not need.
const refreshedAt = new Map<string, { at: number; prefix?: string }>();

export interface CacheSessionIdentity {
  selection: EngineSelection;
  prefix: string;
}

const cacheSessions = new Map<string, CacheSessionIdentity>();

/** Only Cortex-controlled prefix inputs; never persisted or logged. CLI-loaded context can still miss. */
export function cachePrefixIdentity(spec: EngineSpec): string {
  const route = claudeRouteIdentity({ connection: spec.route.connection, configDir: spec.route.claudeConfigDir,
    anthropicBaseUrl: spec.route.anthropicBaseUrl, routeEnv: spec.env.sets, unsetEnv: spec.env.unsets });
  const { isUserInitiated, teamLead, teamWorker, disableSkills, settingSources, clean } = spec.flags;
  return createHash('sha256').update(JSON.stringify([
    resolveSpawnCwd(spec.cwd), route, spec.model, spec.prompt, spec.tools, spec.plugins, spec.mcp, spec.backend,
    { isUserInitiated, teamLead, teamWorker, disableSkills, settingSources, clean },
  ])).digest('hex');
}

export function sameCacheModel(left: string | null, right: string): boolean {
  return left !== null && left.replace(/\[1m\]$/, '') === right.replace(/\[1m\]$/, '');
}

/** The engine supplies its actual spawn spec, not a new request that might reuse an older process. */
export function noteCacheSession(
  backendSessionId: string, spec: EngineSpec, model: string | null, prefix = cachePrefixIdentity(spec),
): void {
  const selected = spec.env.context?.selection;
  if (!selected || selected.backend !== 'claude' || !sameCacheModel(model, spec.model.id ?? '')) {
    cacheSessions.delete(backendSessionId);
    return;
  }
  const selection = { ...selected, connection: spec.route.connection ?? selected.connection, model: spec.model.id! };
  cacheSessions.set(backendSessionId, { selection, prefix });
}

export function cacheSession(backendSessionId: string): CacheSessionIdentity | null {
  const identity = cacheSessions.get(backendSessionId);
  return identity ? { selection: { ...identity.selection }, prefix: identity.prefix } : null;
}

export function forgetCacheSession(backendSessionId: string, prefix: string): void {
  if (cacheSessions.get(backendSessionId)?.prefix === prefix) cacheSessions.delete(backendSessionId);
}

export function noteCacheRefresh(backendSessionId: string, at: number = Date.now(), prefix?: string): void {
  refreshedAt.set(backendSessionId, { at, prefix });
}

function lastTimestampIn(text: string): number | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"timestamp"')) continue;
    try {
      const record = JSON.parse(line) as { timestamp?: unknown; message?: { model?: unknown } };
      if (typeof record.timestamp !== 'string') continue;
      // The CLI writes these itself (interrupts, local errors) without calling the model.
      if (record.message?.model === '<synthetic>') continue;
      const at = Date.parse(record.timestamp);
      if (Number.isFinite(at)) return at;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * When the session last talked to the model: the newest timestamped record in its transcript.
 * Not the file's mtime — the CLI appends untimestamped `last-prompt`/`cost-state` entries when its
 * process exits, which for an idle-closed session is an hour after the last request. Falls back to
 * the mtime when the tail holds no timestamped record. Null when the transcript is missing.
 */
export function lastModelActivity(transcriptPath: string): number | null {
  let fd: number;
  try {
    fd = openSync(transcriptPath, 'r');
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.alloc(stat.size - start);
    readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return lastTimestampIn(text) ?? stat.mtimeMs;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** When the session's prompt cache was last read or written: its last model activity or a later
 *  keep-warm refresh. Null when neither is known. */
export function lastCacheTouch(transcriptPath: string, backendSessionId: string, prefix?: string): number | null {
  const activity = lastModelActivity(transcriptPath);
  const touch = refreshedAt.get(backendSessionId);
  const refreshed = touch && (prefix === undefined || prefix === touch.prefix) ? touch.at : null;
  if (activity === null) return refreshed;
  return refreshed === null ? activity : Math.max(activity, refreshed);
}

export function resetCacheTouches(): void {
  refreshedAt.clear();
  cacheSessions.clear();
}
