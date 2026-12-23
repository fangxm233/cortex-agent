import { createLogger } from '@core/log.js';
import { throttleKeyBlocked } from './throttle-key.js';

const log = createLogger('resume-registry');

// --- Types ---

/** An interactive conversation interrupted by a rate limit, resumed once the limit window resets
 *  by re-routing a message into the channel's pooled session. */
export interface ResumeEntry {
  kind: 'direct';
  /** Opaque provider key. Missing/null entries are legacy and wait for every provider to clear. */
  provider?: string | null;
  channel: string;
  userMessage: string;
  recordedAt: number;
  trackSessionId?: string | null;
  /** Account failover: the conversation continues at once on another login, whether or not
   *  auto-resume is on. */
  failover?: boolean;
}

export interface ProviderResumeCounts {
  sessions: number;
}

export interface ResumePersistence {
  save: (entries: ResumeEntry[]) => Promise<void>;
  load: () => Promise<ResumeEntry[]>;
}

// --- Module state ---
let _persistence: ResumePersistence | null = null;
let _onChange: (() => void) | null = null;
// Conversations dedupe by channel (pooled per channel — only the latest turn matters).
const _direct = new Map<string, ResumeEntry>();

function snapshot(): ResumeEntry[] {
  return [..._direct.values()];
}

function persist(): void {
  _persistence?.save(snapshot()).catch(e => {
    log.error(`Failed to persist resume queue: ${(e as Error).message}`);
  });
}

function fireChange(): void {
  try { _onChange?.(); } catch (e) {
    log.error(`Resume queue onChange failed: ${(e as Error).message}`);
  }
}

function entryIsReady(entry: ResumeEntry, active: Set<string>): boolean {
  return entry.provider ? !throttleKeyBlocked(entry.provider, active) : active.size === 0;
}

/** Ready on its own login's reset, or — a channel that can go on on another free login — as a
 *  failover, whose start auto-resume does not gate. */
function takeable(entry: ResumeEntry, active: Set<string>, switchable: ReadonlySet<string>): ResumeEntry | null {
  if (entryIsReady(entry, active)) return entry;
  return switchable.has(entry.channel) ? { ...entry, failover: true } : null;
}

function takeReadyFrom(
  map: Map<string, ResumeEntry>, active: Set<string>, switchable: ReadonlySet<string>,
  held: ReadonlySet<string>,
): ResumeEntry[] {
  const ready: ResumeEntry[] = [];
  for (const [key, entry] of map) {
    if (held.has(entry.channel)) continue;
    const taken = takeable(entry, active, switchable);
    if (!taken) continue;
    map.delete(key);
    ready.push(taken);
  }
  return ready;
}

// --- Public API ---

async function initResumeRegistry(
  persistence: ResumePersistence,
  onChange?: () => void,
): Promise<void> {
  _persistence = persistence;
  _onChange = onChange ?? null;
  try {
    const persisted = await persistence.load();
    let migrated = false;
    for (const entry of persisted ?? []) {
      // An entry of another kind (a thread queued before threads were retired) has nothing left
      // to resume: it is dropped, and the rewrite below forgets it.
      if (entry.kind !== 'direct') { migrated = true; continue; }
      _direct.set(entry.channel, entry);
    }
    if (migrated) await persistence.save(snapshot());
    log.info(`Initialized — ${_direct.size} pending resume(s) restored`);
  } catch (e) {
    log.error(`Failed to load resume queue: ${(e as Error).message}`);
  }
}

/** Record an interrupted conversation for later resume. Idempotent per channel: a newer record
 *  overwrites the older one. */
function recordResume(entry: ResumeEntry): void {
  _direct.set(entry.channel, entry);
  persist();
  fireChange();
}

/** Put back an entry a dispatch could not start yet, without announcing a change: the next
 *  settled run wakes the dispatcher again. */
function requeueResume(entry: ResumeEntry): void {
  if (_direct.has(entry.channel)) return;
  _direct.set(entry.channel, entry);
  persist();
}

function pendingResumes(): ResumeEntry[] {
  return snapshot();
}

/** Drop the queued resumes of deleted sessions. */
function removeDirectResumesForSessions(sessionIds: Iterable<string>): number {
  const drop = new Set(sessionIds);
  const channels = [..._direct].filter(([, entry]) => entry.trackSessionId && drop.has(entry.trackSessionId)).map(([channel]) => channel);
  for (const channel of channels) _direct.delete(channel);
  if (channels.length > 0) {
    persist();
    fireChange();
  }
  return channels.length;
}

/** Cancel a queued direct resume — the user declining the auto-continue for that channel. */
function removeDirectResume(channel: string): boolean {
  const removed = _direct.delete(channel);
  if (!removed) return false;
  persist();
  fireChange();
  return true;
}

/** Take what may start now: entries whose login is no longer limited, and those of the
 *  `switchable` channels, which can go on on another login. */
function takeReadyResumes(
  activeProviders: string[], switchable: ReadonlySet<string> = new Set(), held: ReadonlySet<string> = new Set(),
): ResumeEntry[] {
  const active = new Set(activeProviders);
  const ready = takeReadyFrom(_direct, active, switchable, held);
  if (ready.length > 0) {
    persist();
    fireChange();
  }
  return ready;
}

/** What takeReadyResumes would take, left in place: a dispatcher takes each entry only as it
 *  starts it, so one still waiting out the stagger survives a restart and stays sendable by hand. */
function peekReadyResumes(
  activeProviders: string[], switchable: ReadonlySet<string> = new Set(), held: ReadonlySet<string> = new Set(),
): ResumeEntry[] {
  const active = new Set(activeProviders);
  const ready: ResumeEntry[] = [];
  for (const entry of _direct.values()) {
    if (held.has(entry.channel)) continue;
    const taken = takeable(entry, active, switchable);
    if (taken) ready.push(taken);
  }
  return ready;
}

/** Take one entry a peek returned, if it is still the queued one for its channel (not since
 *  replaced, sent by hand or dropped). Silent: the dispatcher announces the change once per pass. */
function takeResume(entry: ResumeEntry): boolean {
  const current = _direct.get(entry.channel);
  if (!current || current.recordedAt !== entry.recordedAt) return false;
  _direct.delete(entry.channel);
  persist();
  return true;
}

function getResumeCountsByProvider(): Record<string, ProviderResumeCounts> {
  const counts: Record<string, ProviderResumeCounts> = {};
  for (const entry of snapshot()) {
    if (!entry.provider) continue;
    const count = counts[entry.provider] ??= { sessions: 0 };
    count.sessions++;
  }
  return counts;
}

function getResumeCount(): number {
  return _direct.size;
}

function pendingDirectTrackSessionIds(): string[] {
  return Array.from(_direct.values()).flatMap(entry => entry.trackSessionId ? [entry.trackSessionId] : []);
}


// --- Test helpers ---
function _testReset(): void {
  _direct.clear();
  _persistence = null;
  _onChange = null;
}

export {
  initResumeRegistry,
  recordResume,
  requeueResume,
  pendingResumes,
  removeDirectResume,
  removeDirectResumesForSessions,
  takeReadyResumes,
  peekReadyResumes,
  takeResume,
  getResumeCountsByProvider,
  getResumeCount,
  pendingDirectTrackSessionIds,
  _testReset,
};
