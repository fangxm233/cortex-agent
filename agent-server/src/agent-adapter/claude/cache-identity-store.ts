// Keep-warm's per-session cache facts on disk, so a server restart does not stop keeping idle
// sessions warm. The in-memory maps in cache-touch.ts stay the source of truth; this file is
// their snapshot, read once on first use and rewritten (coalesced) after each change.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '@core/atomic-write.js';
import { registerFlushable } from '@core/json-repository.js';
import { createLogger } from '@core/log.js';
import { STORE_DIR } from '@core/paths.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';

const log = createLogger('cache-identity-store');

export const CACHE_IDENTITY_FILE = path.join(STORE_DIR, 'cache-identities.json');
/** Past the longest keep-warm cap and its last cache hour, an entry can no longer matter. */
const MAX_AGE_MS = 26 * 60 * 60_000;

export interface StoredRefresh {
  at: number;
  prefix?: string;
  readTokens?: number;
  writeTokens?: number;
}

export interface StoredCacheSession {
  identity?: { selection: EngineSelection; prefix: string };
  refresh?: StoredRefresh;
  savedAt: number;
}

interface StoredFile {
  version: 1;
  sessions: Record<string, StoredCacheSession>;
}

function fresh(entry: unknown, now: number): entry is StoredCacheSession {
  const record = entry as StoredCacheSession | null;
  return !!record && typeof record.savedAt === 'number' && now - record.savedAt <= MAX_AGE_MS;
}

/** Entries recent enough to matter; a missing or damaged file reads as empty. */
export function loadCacheSessions(file: string = CACHE_IDENTITY_FILE, now = Date.now()): Map<string, StoredCacheSession> {
  const out = new Map<string, StoredCacheSession>();
  let parsed: Partial<StoredFile>;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredFile>;
  } catch {
    return out;
  }
  for (const [id, entry] of Object.entries(parsed.sessions ?? {})) {
    if (fresh(entry, now)) out.set(id, entry);
  }
  return out;
}

let inflight: Promise<void> | null = null;
let dirty = false;

async function drain(file: string, snapshot: () => Map<string, StoredCacheSession>): Promise<void> {
  while (dirty) {
    dirty = false;
    const now = Date.now();
    const sessions = Object.fromEntries([...snapshot()].filter(([, entry]) => fresh(entry, now)));
    await atomicWrite(file, JSON.stringify({ version: 1, sessions } satisfies StoredFile));
  }
}

/** Write the snapshot soon; changes during a write are folded into one more write. */
export function saveCacheSessions(snapshot: () => Map<string, StoredCacheSession>, file: string = CACHE_IDENTITY_FILE): void {
  dirty = true;
  if (inflight) return;
  inflight = drain(file, snapshot)
    .catch((error) => log.warn(`cache identities not saved: ${(error as Error).message}`))
    .finally(() => {
      inflight = null;
      if (dirty) saveCacheSessions(snapshot, file);
    });
}

export async function flushCacheSessions(): Promise<void> {
  while (inflight) await inflight;
}

registerFlushable({ flush: flushCacheSessions });
