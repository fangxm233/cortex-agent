import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolveSpawnCwd } from '@core/paths.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import type { EngineSpec } from '../types.js';
import { loadCacheSessions, saveCacheSessions, type StoredCacheSession, type StoredRefresh } from './cache-identity-store.js';
import { claudeRouteIdentity } from './spawn-args.js';

const TAIL_BYTES = 512 * 1024;

// A keep-warm refresh reads the cached prefix through a fork that never writes the transcript, so
// the transcript alone says the cache went cold earlier than it did.
const refreshedAt = new Map<string, StoredRefresh>();

export interface CacheSessionIdentity {
  selection: EngineSelection;
  prefix: string;
}

const cacheSessions = new Map<string, CacheSessionIdentity>();
/** When each identity was last noted; the file drops entries too old to matter. */
const notedAt = new Map<string, number>();

// Both maps survive a restart through cache-identity-store; loaded on first use.
let loaded = false;

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  for (const [id, entry] of loadCacheSessions()) {
    if (entry.identity && !cacheSessions.has(id)) {
      cacheSessions.set(id, entry.identity);
      notedAt.set(id, entry.savedAt);
    }
    if (entry.refresh && !refreshedAt.has(id)) refreshedAt.set(id, entry.refresh);
  }
}

function snapshot(): Map<string, StoredCacheSession> {
  const out = new Map<string, StoredCacheSession>();
  for (const [id, identity] of cacheSessions) out.set(id, { identity, savedAt: notedAt.get(id) ?? Date.now() });
  for (const [id, refresh] of refreshedAt) {
    const prior = out.get(id);
    out.set(id, { ...prior, refresh, savedAt: Math.max(prior?.savedAt ?? 0, refresh.at) });
  }
  return out;
}

function persist(): void {
  saveCacheSessions(snapshot);
}

/** Only Cortex-controlled prefix inputs; stored and compared as this hash only. CLI-loaded context can still miss. */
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
  ensureLoaded();
  const selected = spec.env.context?.selection;
  if (!selected || selected.backend !== 'claude' || !sameCacheModel(model, spec.model.id ?? '')) {
    if (cacheSessions.delete(backendSessionId)) persist();
    return;
  }
  const selection = { ...selected, connection: spec.route.connection ?? selected.connection, model: spec.model.id! };
  cacheSessions.set(backendSessionId, { selection, prefix });
  notedAt.set(backendSessionId, Date.now());
  persist();
}

export function cacheSession(backendSessionId: string): CacheSessionIdentity | null {
  ensureLoaded();
  const identity = cacheSessions.get(backendSessionId);
  return identity ? { selection: { ...identity.selection }, prefix: identity.prefix } : null;
}

export function forgetCacheSession(backendSessionId: string, prefix: string): void {
  ensureLoaded();
  if (cacheSessions.get(backendSessionId)?.prefix !== prefix) return;
  cacheSessions.delete(backendSessionId);
  persist();
}

/** What a keep-warm refresh read and wrote, for the cache indicator. */
export interface RefreshUsage {
  readTokens: number;
  writeTokens: number;
}

export function noteCacheRefresh(backendSessionId: string, at: number = Date.now(), prefix?: string, usage?: RefreshUsage): void {
  ensureLoaded();
  refreshedAt.set(backendSessionId, { at, prefix, ...usage });
  persist();
}

/** The last keep-warm refresh recorded for the session, if any. */
export function lastCacheRefresh(backendSessionId: string): StoredRefresh | null {
  ensureLoaded();
  const refresh = refreshedAt.get(backendSessionId);
  return refresh ? { ...refresh } : null;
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

/** The last TAIL_BYTES of the transcript, from its first whole line; null when it cannot be read. */
function readTail(transcriptPath: string): { text: string; mtimeMs: number } | null {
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
    const text = buf.toString('utf8');
    return { text: start > 0 ? text.slice(text.indexOf('\n') + 1) : text, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * When the session last talked to the model: the newest timestamped record in its transcript.
 * Not the file's mtime — the CLI appends untimestamped `last-prompt`/`cost-state` entries when its
 * process exits, which for an idle-closed session is an hour after the last request. Falls back to
 * the mtime when the tail holds no timestamped record. Null when the transcript is missing.
 */
export function lastModelActivity(transcriptPath: string): number | null {
  const tail = readTail(transcriptPath);
  return tail ? lastTimestampIn(tail.text) ?? tail.mtimeMs : null;
}

/** What the session's last model request read from and wrote to its prompt cache. */
export interface CacheRequestUsage {
  at: number;
  readTokens: number;
  writeTokens: number;
  inputTokens: number;
}

type UsageRecord = {
  type?: unknown; timestamp?: unknown;
  message?: { model?: unknown; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
};

function requestUsage(line: string): CacheRequestUsage | null {
  let record: UsageRecord;
  try { record = JSON.parse(line) as UsageRecord; } catch { return null; }
  const usage = record.message?.usage;
  const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
  if (record.type !== 'assistant' || !usage || record.message?.model === '<synthetic>' || !Number.isFinite(at)) return null;
  return {
    at, readTokens: usage.cache_read_input_tokens ?? 0,
    writeTokens: usage.cache_creation_input_tokens ?? 0, inputTokens: usage.input_tokens ?? 0,
  };
}

/** The last model request's cache usage in the transcript tail; null when there is none. */
export function lastCacheUsage(transcriptPath: string): CacheRequestUsage | null {
  const lines = readTail(transcriptPath)?.text.split('\n') ?? [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    const usage = requestUsage(lines[i]);
    if (usage) return usage;
  }
  return null;
}

/** When the session's prompt cache was last read or written: its last model activity or a later
 *  keep-warm refresh. Null when neither is known. */
export function lastCacheTouch(transcriptPath: string, backendSessionId: string, prefix?: string): number | null {
  ensureLoaded();
  const activity = lastModelActivity(transcriptPath);
  const touch = refreshedAt.get(backendSessionId);
  const refreshed = touch && (prefix === undefined || prefix === touch.prefix) ? touch.at : null;
  if (activity === null) return refreshed;
  return refreshed === null ? activity : Math.max(activity, refreshed);
}

/** Tests: forget everything in memory and do not read the file. */
export function resetCacheTouches(): void {
  refreshedAt.clear();
  cacheSessions.clear();
  notedAt.clear();
  loaded = true;
}

/** Tests: forget memory and read the file again on next use, as after a restart. */
export function reloadCacheTouches(): void {
  refreshedAt.clear();
  cacheSessions.clear();
  notedAt.clear();
  loaded = false;
}
