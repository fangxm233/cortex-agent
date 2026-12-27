import type { EngineSelection } from '@domain/agents/engine-selection.js';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AsyncMutex } from '@core/async-mutex.js';
import { STORE_DIR } from '@core/paths.js';
import type { SessionContextUsage } from '@core/types/agent-types.js';
import {
  cloneSessionRegistryState,
  commitSessionRegistryEvents,
  compactSessionRegistry,
  loadSessionRegistryState,
  shouldCompactSessionRegistry,
  stageSessionRegistryEvent,
  readSessionRegistryReadOnly,
  PATCH_KEYS,
  type ConversationFields,
  type ConversationHeader,
  type PendingSessionDelete,
  type SessionDeleteCleanup,
  type SessionOrigin,
  type SessionPatchFields,
  type SessionPatchUnsetKey,
  type SessionRecord,
  type SessionRegistryEvent,
  type SessionRegistryJournalOptions,
  type SessionRegistryState,
  type TurnRecord,
} from './session-registry-journal.js';
import { registerFlushable } from '@core/json-repository.js';
import type { AllowedPath } from '@core/types/allowed-path.js';

export const REGISTRY_FILE = path.join(STORE_DIR, 'session-registry.jsonl');

export {
  type SessionOrigin,
  type TurnRecord,
  type ConversationFields,
  type ConversationHeader,
};

/** In-memory channel→sessionId resolver (never persisted). A resolver that returns a string wins
 *  over any persisted bind; returning `null`/`undefined` falls through to the next resolver, then to
 *  the persisted bindings index. Registered by conduit-aware platforms (TUI, app.ts). */
export type ConduitResolver = (channel: string) => string | null | undefined;

/** Compute the minimal patch from `current` to `next`. A key present in `current` but gone from
 *  `next` (→ `undefined`) is unset; a changed key (incl. an explicit `null`) is set; unchanged keys
 *  are omitted. Returns `null` when nothing changed so the caller appends no event. */
function diffRecord(
  current: SessionRecord,
  next: SessionRecord,
): { fields: SessionPatchFields; unset: SessionPatchUnsetKey[] } | null {
  const fields: Record<string, unknown> = {};
  const unset: SessionPatchUnsetKey[] = [];
  for (const key of PATCH_KEYS) {
    const cur = current[key];
    const nxt = next[key];
    const curHas = cur !== undefined;
    const nxtHas = nxt !== undefined;
    if (!curHas && !nxtHas) continue;
    if (curHas && !nxtHas) { unset.push(key); continue; }
    if (!isDeepStrictEqual(cur, nxt)) fields[key] = nxt;
  }
  if (Object.keys(fields).length === 0 && unset.length === 0) return null;
  return { fields: fields as SessionPatchFields, unset };
}

export interface Session extends Omit<SessionRecord, 'contextUsage'> {
  contextUsage?: SessionContextUsage;
}

export interface PendingDeletion {
  session: Session;
  cleanup: SessionDeleteCleanup;
}

export type SessionRegistryData = Record<string, Session>;
export type SessionRegistryRepoOptions = SessionRegistryJournalOptions;

type UpdateFields = Partial<Pick<Session,
  'lastUsedAt' | 'label' | 'selection' | 'backend' | 'agentName' | 'backendSessionId' | 'contextUsage'
>> & { sessionId?: never };

export interface RegisterSessionOpts {
  sessionId: string;
  channel: string;
  backend: string;
  kind: 'local' | 'scheduled';
  origin?: SessionOrigin;
  projectId?: string;
  label?: string | null;
  selection?: EngineSelection | null;
  agentName?: string | null;
  backendSessionId?: string | null;
  scheduleId?: string | null;
  boardId?: string | null;
  teamLeadId?: string | null;
  workerName?: string | null;
  workerBrief?: string | null;
  clean?: boolean;
  workspaceDir?: string | null;
  allowedPaths?: AllowedPath[];
}

/** Mutators available inside `batch(fn)` — each works on the one staged state, so several events land
 *  in a single append (§5). Read APIs are not exposed; read from the returned records. */
export interface SessionRegistryBatch {
  registerSession(opts: RegisterSessionOpts): Promise<void>;
  updateSession(sessionId: string, updates: UpdateFields): Promise<void>;
  updateById(sessionId: string, mutate: (record: Session) => Session): Promise<Session | null>;
  bindChannel(channel: string, sessionId: string): Promise<void>;
  unbindChannel(channel: string): Promise<void>;
  beginTurn(channel: string, turn: TurnRecord): Promise<void>;
  patchTurn(channel: string, turnIndex: number, fields: Partial<TurnRecord>): Promise<void>;
  truncateTurns(channel: string, fromIndex: number): Promise<void>;
  clearTurns(channel: string): Promise<void>;
  setConversation(channel: string, fields: ConversationFields): Promise<void>;
  clearConversation(channel: string): Promise<void>;
  /** Synchronous reads off the staged state, earlier ops of the batch included — let a façade find-turn / set-if-missing atomically. */
  getTurns(channel: string): TurnRecord[];
  getConversationHeader(channel: string): ConversationHeader | null;
}

function cloneSession(record: SessionRecord): Session {
  return { ...record, selection: record.selection ? { ...record.selection } : null } as Session;
}

function toStoredRecord(session: Session): SessionRecord {
  return session as SessionRecord;
}

function sortRecent(records: Iterable<SessionRecord>): Session[] {
  return Array.from(records, cloneSession)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

function sortPending(entries: Iterable<PendingSessionDelete>): PendingDeletion[] {
  return Array.from(entries, entry => ({
    session: cloneSession(entry.session),
    cleanup: { claudeBackupPaths: [...entry.cleanup.claudeBackupPaths] },
  })).sort((a, b) => b.session.lastUsedAt.localeCompare(a.session.lastUsedAt));
}

function trimLabel(label: string | null | undefined): string | null {
  return label?.substring(0, 60) || null;
}

function toCutoffMs(cutoff: number | Date): number {
  return cutoff instanceof Date ? cutoff.getTime() : cutoff;
}

function parseLastUsedAtMs(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function setContextUsage(record: Session, usage: SessionContextUsage | null): Session {
  if (usage === null) {
    delete record.contextUsage;
    return record;
  }
  record.contextUsage = usage;
  return record;
}

export function effectiveBackendSessionId(rec: Pick<Session, 'sessionId' | 'backendSessionId'>): string | null {
  return rec.backendSessionId === undefined ? rec.sessionId : rec.backendSessionId;
}

/** One mutation being planned. `state` already holds every event staged before it, this mutation's
 *  own included; `emit` validates an event against it and stages it. */
interface RegistryTx {
  readonly state: SessionRegistryState;
  emit(event: SessionRegistryEvent): void;
}

interface QueuedMutation {
  plan: (tx: RegistryTx) => unknown;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
}

/** What a mutation writes, for reads of the same thing requested after it. */
const sessionKey = (sessionId: string): string => `session:${sessionId}`;
const channelKey = (channel: string): string => `channel:${channel}`;
/** What a mutation that cannot name its session or channel writes: every read waits for it. */
const EVERYTHING = '*';

/**
 * The session registry. Two copies of the journal's state are kept:
 * - `committed` holds what is on disk. Reads come straight from it and take no lock.
 * - `staged` runs ahead of it by the events being written. Mutations are planned on it one after the
 *   other; everything queued while an fsync ran goes out in the next append, with one fsync.
 *
 * A mutation settles only once it is durable, and a read sees every write requested before it, awaited
 * or not. A read of one session or channel waits only for that one's writes, so a session opening a
 * turn is not held up by other sessions' fsyncs; a listing waits for the writes in flight.
 */
export class SessionRegistryRepo {
  /** Serializes loading, appends and compaction. */
  private readonly mutex = new AsyncMutex();
  private readonly options: SessionRegistryRepoOptions;
  private states: { committed: SessionRegistryState; staged: SessionRegistryState } | null = null;
  private readonly queue: QueuedMutation[] = [];
  /** Key → the last unsettled mutation that writes it. Mutations settle in the order they queued. */
  private readonly unsettled = new Map<string, Promise<unknown>>();
  private conduitResolvers: ConduitResolver[] = [];

  constructor(private readonly filePath: string = REGISTRY_FILE, options: SessionRegistryRepoOptions = {}) {
    this.options = options;
  }

  async registerSession(opts: RegisterSessionOpts): Promise<void> {
    await this.mutate([sessionKey(opts.sessionId)], (tx) => this.doRegisterSession(tx, opts));
  }

  private doRegisterSession(tx: RegistryTx, opts: RegisterSessionOpts): void {
    const now = new Date().toISOString();
    this.writePut(tx, {
      sessionId: opts.sessionId,
      projectId: opts.projectId ?? 'general',
      channel: opts.channel,
      backend: opts.backend,
      kind: opts.kind,
      origin: opts.origin ?? (opts.kind === 'scheduled' ? 'scheduled' : 'direct'),
      createdAt: now,
      lastUsedAt: now,
      label: trimLabel(opts.label),
      selection: opts.selection ? { ...opts.selection } : null,
      agentName: opts.agentName ?? null,
      backendSessionId: opts.backendSessionId ?? null,
      scheduleId: opts.scheduleId ?? null,
      boardId: opts.boardId ?? null,
      ...(opts.teamLeadId
        ? {
          teamLeadId: opts.teamLeadId, workerName: opts.workerName ?? null,
          workerBrief: opts.workerBrief ?? null,
        }
        : {}),
      ...(opts.clean ? { clean: true, workspaceDir: opts.workspaceDir ?? null } : {}),
      ...(opts.clean && opts.allowedPaths?.length ? { allowedPaths: opts.allowedPaths.map(p => ({ ...p })) } : {}),
    });
  }

  async convertToDirect(sessionId: string, opts: { channel: string }): Promise<Session | null> {
    return this.updateById(sessionId, (record) => ({
      ...record,
      channel: opts.channel,
      kind: 'local',
      origin: 'direct',
    }));
  }

  async updateSession(sessionId: string, updates: UpdateFields): Promise<void> {
    if ('sessionId' in updates) throw new Error('updateSession may not change sessionId');
    await this.mutate([sessionKey(sessionId)], (tx) => this.doUpdateSession(tx, sessionId, updates));
  }

  private doUpdateSession(tx: RegistryTx, sessionId: string, updates: UpdateFields): void {
    const current = tx.state.live.get(sessionId);
    if (!current) return;
    this.writePatch(tx, current, {
      ...current,
      lastUsedAt: updates.lastUsedAt ?? current.lastUsedAt,
      label: updates.label !== undefined ? trimLabel(updates.label) : current.label,
      selection: updates.selection !== undefined ? updates.selection : current.selection,
      backend: updates.backend ?? current.backend,
      agentName: updates.agentName !== undefined ? updates.agentName : current.agentName,
      backendSessionId: updates.backendSessionId !== undefined
        ? updates.backendSessionId
        : current.backendSessionId,
      contextUsage: updates.contextUsage !== undefined ? updates.contextUsage : current.contextUsage,
    } as SessionRecord);
  }

  async updateContextUsage(sessionId: string, usage: SessionContextUsage | null): Promise<void> {
    await this.updateById(sessionId, (record) => setContextUsage({ ...record } as Session, usage));
  }

  async listRecentSessions(limit = 10): Promise<Session[]> {
    return this.read((state) => sortRecent(state.live.values()).slice(0, limit));
  }

  async getById(sessionId: string): Promise<Session | null> {
    return this.read((state) => {
      const record = state.live.get(sessionId);
      return record ? cloneSession(record) : null;
    }, sessionKey(sessionId));
  }

  async listByProject(projectId: string): Promise<Session[]> {
    return this.read((state) => sortRecent(filterLive(state, s => s.projectId === projectId)));
  }

  async listByOrigin(origin: SessionOrigin, projectId?: string): Promise<Session[]> {
    return this.read((state) => sortRecent(
      filterLive(state, s => s.origin === origin && (projectId === undefined || s.projectId === projectId)),
    ));
  }

  /** Every worker owned by `leadSessionId`, active or not. */
  async listWorkers(leadSessionId: string): Promise<Session[]> {
    return this.read((state) => sortRecent(filterLive(state, s => s.teamLeadId === leadSessionId)));
  }

  async listResumable(projectId?: string): Promise<Session[]> {
    return this.read((state) => sortRecent(
      filterLive(state, s => s.kind !== 'scheduled' && (projectId === undefined || s.projectId === projectId)),
    ));
  }

  /** Storage primitive behind use-count admission — the in-memory counter and lease semantics live
   *  in `@domain/sessions/session-use.ts`. Patches `lastUsedAt=now` iff the session is live and NOT
   *  pending deletion; returns whether the touch landed. */
  async touchSessionUse(sessionId: string): Promise<boolean> {
    return this.mutate([sessionKey(sessionId)], (tx) => {
      const current = tx.state.live.get(sessionId);
      if (!current || tx.state.pending.has(sessionId)) return false;
      this.writePatch(tx, current, { ...current, lastUsedAt: new Date().toISOString() });
      return true;
    });
  }

  /** Metadata-only mutations share the registry lock and never touch activity/read timestamps. */
  async setStarred(sessionId: string, starred: boolean): Promise<Session | null> {
    return this.updateById(sessionId, record => ({ ...record, starred }));
  }

  async rename(sessionId: string, label: string): Promise<Session | null> {
    return this.updateById(sessionId, record => ({ ...record, label, labelRenamed: true }));
  }

  /** First-message titles may fill a blank label, but must not replace a concurrent manual rename. */
  async fillLabelIfAbsent(sessionId: string, text: string): Promise<Session | null> {
    const label = trimLabel(text.trim());
    return this.updateById(sessionId, record => (
      record.label?.trim() || !label ? record : { ...record, label }
    ));
  }

  async markRead(sessionId: string): Promise<void> {
    await this.updateById(sessionId, (record) => ({
      ...record,
      lastReadAt: new Date().toISOString(),
    }));
  }

  /** Bind a session to a board, replacing any earlier binding. `boardBlockFor` is left alone: a
   *  new boardId no longer matches it, which is what delivers the [Board] block on the next turn. */
  async bindBoard(sessionId: string, boardId: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      record.boardId === boardId ? record : { ...record, boardId }
    ));
  }

  /** Record that the `[Board]` block for `boardId` is now in this session's backend history. */
  async markBoardBlockDelivered(sessionId: string, boardId: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => ({ ...record, boardBlockFor: boardId }));
  }

  /** Forget the delivery marker so the next turn re-injects the block. Called after compaction,
   *  which drops the copy that was in backend history. */
  async clearBoardBlockDelivery(sessionId: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      record.boardBlockFor == null ? record : { ...record, boardBlockFor: null }
    ));
  }

  /** Record which version of the `[Worker]` rules this worker's backend history now holds. */
  async markWorkerBlockDelivered(sessionId: string, version: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      record.workerBlockFor === version ? record : { ...record, workerBlockFor: version }
    ));
  }

  /** Forget the delivered rules so the next turn re-sends them; compaction drops the delivered copy. */
  async clearWorkerBlockDelivery(sessionId: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      record.workerBlockFor == null ? record : { ...record, workerBlockFor: null }
    ));
  }

  /** Replace a session's authorized paths. `allowedPathsBlockFor` is left alone: a list that no
   *  longer matches it is what delivers the `[Authorized Paths]` block on the next turn. */
  async setAllowedPaths(sessionId: string, allowedPaths: AllowedPath[]): Promise<Session | null> {
    return this.updateById(sessionId, (record) => ({ ...record, allowedPaths: allowedPaths.map(p => ({ ...p })) }));
  }

  /** Record which list (its serialized key, null for none) the backend history now holds. */
  async markAllowedPathsBlockDelivered(sessionId: string, key: string | null): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      (record.allowedPathsBlockFor ?? null) === key ? record : { ...record, allowedPathsBlockFor: key }
    ));
  }

  /** Forget the delivered list so the next turn re-sends it; compaction drops the delivered copy. */
  async clearAllowedPathsBlockDelivery(sessionId: string): Promise<Session | null> {
    return this.updateById(sessionId, (record) => (
      record.allowedPathsBlockFor == null ? record : { ...record, allowedPathsBlockFor: null }
    ));
  }

  // --- Channel bindings (channel → conversation sessionId) ------------------------------------

  /** Register an in-memory conduit resolver. Never persisted; a resolver answer wins over a
   *  persisted bind (§6). Returns an unregister callback. */
  registerConduitResolver(fn: ConduitResolver): () => void {
    this.conduitResolvers.push(fn);
    return () => {
      const idx = this.conduitResolvers.indexOf(fn);
      if (idx >= 0) this.conduitResolvers.splice(idx, 1);
    };
  }

  /** Resolve the conversation session for a channel: in-memory resolvers first (a string wins),
   *  then the persisted bindings index. */
  async getBoundSessionId(channel: string): Promise<string | null> {
    for (const resolve of this.conduitResolvers) {
      const answer = resolve(channel);
      if (typeof answer === 'string' && answer) return answer;
    }
    return this.read((state) => state.bindings.get(channel) ?? null, channelKey(channel));
  }

  async bindChannel(channel: string, sessionId: string): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doBindChannel(tx, channel, sessionId));
  }

  async unbindChannel(channel: string): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doUnbindChannel(tx, channel));
  }

  /**
   * Release every channel `sessionIds` still hold, in one append: the bindings that point at them,
   * and the conversation header and turns of each channel whose conversation names one of them.
   * Retention runs this before it removes a deleted session's files, so no channel stays bound to
   * a session that can no longer be leased while that cleanup runs (or fails and is retried).
   * Returns the number of channels touched.
   */
  async releaseChannels(sessionIds: Iterable<string>): Promise<number> {
    const targets = new Set(sessionIds);
    if (targets.size === 0) return 0;
    return this.mutate([EVERYTHING], (tx) => {
      const unbound = Array.from(tx.state.bindings)
        .filter(([, boundId]) => targets.has(boundId))
        .map(([channel]) => channel);
      const cleared = Array.from(tx.state.conversations)
        .filter(([, header]) => header.sessionId && targets.has(header.sessionId))
        .map(([channel]) => channel);
      for (const channel of unbound) tx.emit({ v: 1, op: 'unbind', channel });
      for (const channel of cleared) {
        tx.emit({ v: 1, op: 'conversation', channel, kind: 'clear' });
        tx.emit({ v: 1, op: 'turn', channel, kind: 'clear' });
      }
      return new Set([...unbound, ...cleared]).size;
    });
  }

  async listBindings(): Promise<Array<{ channel: string; sessionId: string }>> {
    return this.read((state) =>
      Array.from(state.bindings, ([channel, sessionId]) => ({ channel, sessionId })));
  }

  // --- Turn history (channel → ordered turns) -------------------------------------------------

  async beginTurn(channel: string, turn: TurnRecord): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doBeginTurn(tx, channel, turn));
  }

  async patchTurn(channel: string, turnIndex: number, fields: Partial<TurnRecord>): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doPatchTurn(tx, channel, turnIndex, fields));
  }

  async truncateTurns(channel: string, fromIndex: number): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doTruncateTurns(tx, channel, fromIndex));
  }

  async clearTurns(channel: string): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doClearTurns(tx, channel));
  }

  async getTurns(channel: string): Promise<TurnRecord[]> {
    return this.read((state) => readTurns(state, channel), channelKey(channel));
  }

  // --- Conversation headers (channel → session identity of the hosted conversation) -----------

  async getConversationHeader(channel: string): Promise<ConversationHeader | null> {
    return this.read((state) => readConversationHeader(state, channel), channelKey(channel));
  }

  async setConversation(channel: string, fields: ConversationFields): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doSetConversation(tx, channel, fields));
  }

  async clearConversation(channel: string): Promise<void> {
    await this.mutate([channelKey(channel)], (tx) => this.doClearConversation(tx, channel));
  }

  /** Header + turns for a channel, read together (or null when the channel has no header). */
  async readConversation(channel: string): Promise<{ header: ConversationHeader; turns: TurnRecord[] } | null> {
    return this.read((state) => {
      const header = readConversationHeader(state, channel);
      if (!header) return null;
      return { header, turns: readTurns(state, channel) };
    }, channelKey(channel));
  }

  /** Every channel that has a conversation header, with its turns — one consistent scan. */
  async listConversations(): Promise<Array<{ channel: string; header: ConversationHeader; turns: TurnRecord[] }>> {
    return this.read((state) =>
      Array.from(state.conversations, ([channel, header]) => ({
        channel,
        header: { ...header },
        turns: readTurns(state, channel),
      })));
  }

  /** Run several mutations as ONE append (T2/T3 need put+bind+turn atomically — never a put without
   *  its bind, §5): readers see all of them or none, and if `fn` throws none is written. The ops mirror
   *  the top-level mutators but share the staged state. Name the `channel` when that is all the batch
   *  writes; without it every read waits for the batch. */
  async batch<T>(fn: (ops: SessionRegistryBatch) => Promise<T>, channel?: string): Promise<T> {
    return this.mutate([channel === undefined ? EVERYTHING : channelKey(channel)], (tx) => fn(this.batchOps(tx)));
  }

  private batchOps(tx: RegistryTx): SessionRegistryBatch {
    return {
      registerSession: async (opts) => this.doRegisterSession(tx, opts),
      updateSession: async (sessionId, updates) => {
        if ('sessionId' in updates) throw new Error('updateSession may not change sessionId');
        this.doUpdateSession(tx, sessionId, updates);
      },
      updateById: async (sessionId, mutate) => this.doUpdateById(tx, sessionId, mutate),
      bindChannel: async (channel, sessionId) => this.doBindChannel(tx, channel, sessionId),
      unbindChannel: async (channel) => this.doUnbindChannel(tx, channel),
      beginTurn: async (channel, turn) => this.doBeginTurn(tx, channel, turn),
      patchTurn: async (channel, turnIndex, fields) => this.doPatchTurn(tx, channel, turnIndex, fields),
      truncateTurns: async (channel, fromIndex) => this.doTruncateTurns(tx, channel, fromIndex),
      clearTurns: async (channel) => this.doClearTurns(tx, channel),
      setConversation: async (channel, fields) => this.doSetConversation(tx, channel, fields),
      clearConversation: async (channel) => this.doClearConversation(tx, channel),
      getTurns: (channel) => readTurns(tx.state, channel),
      getConversationHeader: (channel) => readConversationHeader(tx.state, channel),
    };
  }

  private doBindChannel(tx: RegistryTx, channel: string, sessionId: string): void {
    if (tx.state.bindings.get(channel) === sessionId) return;
    tx.emit({ v: 1, op: 'bind', channel, sessionId });
  }

  private doUnbindChannel(tx: RegistryTx, channel: string): void {
    if (!tx.state.bindings.has(channel)) return;
    tx.emit({ v: 1, op: 'unbind', channel });
  }

  private doBeginTurn(tx: RegistryTx, channel: string, turn: TurnRecord): void {
    tx.emit({ v: 1, op: 'turn', channel, kind: 'begin', turn: { ...turn } });
  }

  private doPatchTurn(tx: RegistryTx, channel: string, turnIndex: number, fields: Partial<TurnRecord>): void {
    tx.emit({ v: 1, op: 'turn', channel, kind: 'patch', turnIndex, fields: { ...fields } });
  }

  private doTruncateTurns(tx: RegistryTx, channel: string, fromIndex: number): void {
    tx.emit({ v: 1, op: 'turn', channel, kind: 'truncate', fromIndex });
  }

  private doClearTurns(tx: RegistryTx, channel: string): void {
    tx.emit({ v: 1, op: 'turn', channel, kind: 'clear' });
  }

  private doSetConversation(tx: RegistryTx, channel: string, fields: ConversationFields): void {
    tx.emit({ v: 1, op: 'conversation', channel, kind: 'set', fields: { ...fields } });
  }

  private doClearConversation(tx: RegistryTx, channel: string): void {
    if (!tx.state.conversations.has(channel)) return;
    tx.emit({ v: 1, op: 'conversation', channel, kind: 'clear' });
  }

  async listPendingDeletions(): Promise<PendingDeletion[]> {
    return this.read((state) => sortPending(state.pending.values()));
  }

  /**
   * Begin deleting every session retention may take (`selectExpired`), all in one append that lands
   * before the caller starts any cleanup. `prepareCleanup` touches the disk, so it runs before the
   * append and holds no other session up; a session that changed meanwhile was in use after all, and
   * waits for the next sweep.
   */
  async beginDeleteExpired(
    cutoff: number | Date,
    protectedIds: Iterable<string>,
    prepareCleanup: PrepareDeleteCleanup = noDeleteCleanup,
  ): Promise<PendingDeletion[]> {
    const blocked = new Set(protectedIds);
    const select = (state: SessionRegistryState): Session[] =>
      selectExpired(sortRecent(state.live.values()), toCutoffMs(cutoff), blocked);
    const prepared = await this.prepareDeletions(select, prepareCleanup);
    if (prepared.size === 0) return [];
    return this.mutate([EVERYTHING], (tx) => deletionTargets(tx.state, select(tx.state)).flatMap((target) => {
      const cleanup = cleanupIfUnchanged(prepared, target);
      return cleanup ? [this.writeDeleteIntent(tx, target.session, cleanup)] : [];
    }));
  }

  /** Begin deleting these sessions by id, with every worker of a lead among them. Ids that are not
   *  live are skipped. Nothing protects a session here: the caller checks it is not in use. */
  async beginDelete(
    sessionIds: Iterable<string>,
    prepareCleanup: PrepareDeleteCleanup = noDeleteCleanup,
  ): Promise<PendingDeletion[]> {
    const ids = new Set(sessionIds);
    const select = (state: SessionRegistryState): Session[] => sortRecent(state.live.values())
      .filter(record => ids.has(record.sessionId) || (!!record.teamLeadId && ids.has(record.teamLeadId)));
    const prepared = await this.prepareDeletions(select, prepareCleanup);
    return this.mutate([EVERYTHING], async (tx) => {
      const removed: PendingDeletion[] = [];
      for (const target of deletionTargets(tx.state, select(tx.state))) {
        // Every one of them goes, so one that changed since it was prepared is prepared again.
        const cleanup = cleanupIfUnchanged(prepared, target) ?? await prepareCleanup(target.session, target.turns);
        removed.push(this.writeDeleteIntent(tx, target.session, cleanup));
      }
      return removed;
    });
  }

  private async prepareDeletions(
    select: (state: SessionRegistryState) => Session[],
    prepareCleanup: PrepareDeleteCleanup,
  ): Promise<Map<string, PreparedDeletion>> {
    const targets = await this.read((state) => deletionTargets(state, select(state)));
    const prepared = new Map<string, PreparedDeletion>();
    for (const target of targets) {
      const cleanup = await prepareCleanup({ ...target.session }, target.turns);
      prepared.set(target.session.sessionId, { ...target, cleanup });
    }
    return prepared;
  }

  private writeDeleteIntent(tx: RegistryTx, session: Session, cleanup: SessionDeleteCleanup): PendingDeletion {
    tx.emit({ v: 1, op: 'delete-intent', id: session.sessionId, record: toStoredRecord(session), cleanup });
    return { session: cloneSession(toStoredRecord(session)), cleanup };
  }

  async commitDeletion(sessionId: string): Promise<boolean> {
    return (await this.commitDeletions([sessionId])).length > 0;
  }

  /** Commit several pending deletions with one append. Ids that are not pending are skipped;
   *  returns the ids that were committed. */
  async commitDeletions(sessionIds: Iterable<string>): Promise<string[]> {
    return this.mutate([EVERYTHING], (tx) => {
      const ids = [...new Set(sessionIds)].filter(id => tx.state.pending.has(id));
      for (const id of ids) tx.emit({ v: 1, op: 'delete-commit', id });
      return ids;
    });
  }

  async compactNow(): Promise<void> {
    await this.mutex.run(async () => {
      await compactSessionRegistry(this.filePath, (await this.loadStates()).committed, this.options);
    });
  }

  invalidate(): void {
    this.states = null;
  }

  /** Resolves once every mutation requested before it has settled. */
  flush(): Promise<void> {
    return this.mutex.run(async () => {});
  }

  /** Read what is on disk, from memory, once the writes requested before it have settled: those of
   *  the session or channel `key` names, or all of them when the read is about no single one. */
  private async read<T>(fn: (state: SessionRegistryState) => T, key?: string): Promise<T> {
    const awaited = key === undefined
      ? [...this.unsettled.values()]
      : [key, EVERYTHING].flatMap(k => this.unsettled.get(k) ?? []);
    if (awaited.length > 0) await Promise.all(awaited);
    const states = this.states ?? await this.mutex.run(() => this.loadStates());
    return fn(states.committed);
  }

  /** Queue one mutation; `keys` name what it writes. Settles once it is durable. */
  private mutate<T>(keys: string[], plan: (tx: RegistryTx) => T | Promise<T>): Promise<T> {
    const settled = new Promise<T>((resolve, reject) => { this.queue.push({ plan, resolve, reject }); });
    this.trackUnsettled(keys, settled);
    // One lock turn per mutation: whichever comes first takes the whole queue, and `flush` has only to
    // line up behind them.
    void this.mutex.run(() => this.commitQueued());
    return settled;
  }

  private trackUnsettled(keys: string[], settled: Promise<unknown>): void {
    const quiet = settled.then(() => {}, () => {}).then(() => {
      for (const key of keys) if (this.unsettled.get(key) === quiet) this.unsettled.delete(key);
    });
    for (const key of keys) this.unsettled.set(key, quiet);
  }

  /** Plan everything queued on the staged state, then write it with one append and one fsync. */
  private async commitQueued(): Promise<void> {
    const group = this.queue.splice(0);
    if (group.length === 0) return;
    const planned: Array<{ mutation: QueuedMutation; value: unknown }> = [];
    try {
      const states = await this.loadStates();
      const events: SessionRegistryEvent[] = [];
      for (const mutation of group) {
        const own: SessionRegistryEvent[] = [];
        const { staged } = states;
        const emit = (event: SessionRegistryEvent): void => {
          stageSessionRegistryEvent(staged, event);
          own.push(event);
        };
        try {
          planned.push({ mutation, value: await mutation.plan({ state: staged, emit }) });
          events.push(...own);
        } catch (error) {
          mutation.reject(error);
          if (own.length > 0) states.staged = restage(states.committed, events);
        }
      }
      try {
        await commitSessionRegistryEvents(this.filePath, states.committed, events, this.options);
      } catch (error) {
        states.staged = cloneSessionRegistryState(states.committed);
        throw error;
      }
      if (events.length > 0) await this.maybeCompact(states.committed);
      for (const { mutation, value } of planned) mutation.resolve(value);
    } catch (error) {
      // Settled ones ignore this: only what the failed load, append or compaction covered is left.
      for (const mutation of group) mutation.reject(error);
    }
  }

  private async loadStates(): Promise<{ committed: SessionRegistryState; staged: SessionRegistryState }> {
    if (!this.states) {
      const committed = await loadSessionRegistryState(this.filePath, this.options);
      this.states = { committed, staged: cloneSessionRegistryState(committed) };
    }
    return this.states;
  }

  private writePut(tx: RegistryTx, record: Session): void {
    tx.emit({ v: 1, op: 'put', id: record.sessionId, record: toStoredRecord(record) });
  }

  private async updateById(
    sessionId: string,
    mutate: (record: Session) => Session,
  ): Promise<Session | null> {
    return this.mutate([sessionKey(sessionId)], (tx) => this.doUpdateById(tx, sessionId, mutate));
  }

  private doUpdateById(
    tx: RegistryTx,
    sessionId: string,
    mutate: (record: Session) => Session,
  ): Session | null {
    const current = tx.state.live.get(sessionId);
    if (!current) return null;
    const next = mutate(cloneSession(current));
    this.writePatch(tx, current, next as SessionRecord);
    return next;
  }

  /** Emit a `patch` for the delta between `current` (live) and `next`. No-op when nothing changed. */
  private writePatch(tx: RegistryTx, current: SessionRecord, next: SessionRecord): void {
    const delta = diffRecord(current, next);
    if (!delta) return;
    tx.emit({
      v: 1,
      op: 'patch',
      id: current.sessionId,
      fields: delta.fields,
      ...(delta.unset.length ? { unset: delta.unset } : {}),
    });
  }

  private async maybeCompact(state: SessionRegistryState): Promise<void> {
    if (shouldCompactSessionRegistry(state, this.options)) {
      await compactSessionRegistry(this.filePath, state, this.options);
    }
  }
}

type PrepareDeleteCleanup = (session: Session, turns: TurnRecord[]) => Promise<SessionDeleteCleanup>;

const noDeleteCleanup: PrepareDeleteCleanup = async () => ({ claudeBackupPaths: [] });

/** A session about to be deleted, with the turns of every channel whose conversation names it. */
interface DeletionTarget {
  session: Session;
  turns: TurnRecord[];
}

interface PreparedDeletion extends DeletionTarget {
  cleanup: SessionDeleteCleanup;
}

function deletionTargets(state: SessionRegistryState, sessions: Session[]): DeletionTarget[] {
  if (sessions.length === 0) return [];
  const channelsBySession = conversationChannelsBySession(state);
  return sessions.map(session => ({
    session,
    turns: (channelsBySession.get(session.sessionId) ?? []).flatMap(channel => readTurns(state, channel)),
  }));
}

/** The cleanup prepared for `target`, unless the session or its turns changed since. */
function cleanupIfUnchanged(prepared: Map<string, PreparedDeletion>, target: DeletionTarget): SessionDeleteCleanup | null {
  const entry = prepared.get(target.session.sessionId);
  if (!entry) return null;
  return isDeepStrictEqual([entry.session, entry.turns], [target.session, target.turns]) ? entry.cleanup : null;
}

/** The staged state again without a mutation that failed halfway: what is on disk plus `events`. */
function restage(committed: SessionRegistryState, events: SessionRegistryEvent[]): SessionRegistryState {
  const staged = cloneSessionRegistryState(committed);
  for (const event of events) stageSessionRegistryEvent(staged, event);
  return staged;
}

/**
 * The sessions retention deletes. A starred session and a board's session are kept however old: the
 * user marked one, and the other is part of the work a board records. A team worker lives as long as
 * its lead: kept while the lead exists, deleted with it — unless it is starred itself, since a star
 * means "never auto-delete", for a worker too. In-use sessions are in `blocked`: the store keeps no
 * use counter, `domain/sessions/session-retention.ts` unions `activeSessionUseIds()` into it.
 */
function selectExpired(records: Session[], cutoffMs: number, blocked: Set<string>): Session[] {
  const expired = (record: Session): boolean => {
    if (record.starred === true || record.boardId) return false;
    const lastUsedAtMs = parseLastUsedAtMs(record.lastUsedAt);
    return lastUsedAtMs !== null && lastUsedAtMs < cutoffMs;
  };
  const leadsDeleted = new Set(records
    .filter(record => !record.teamLeadId && !blocked.has(record.sessionId) && expired(record))
    .map(record => record.sessionId));
  const liveIds = new Set(records.map(record => record.sessionId));
  return records.filter((record) => {
    if (blocked.has(record.sessionId) || record.starred === true) return false;
    const leadId = record.teamLeadId && liveIds.has(record.teamLeadId) ? record.teamLeadId : null;
    return leadId ? leadsDeleted.has(leadId) : expired(record);
  });
}

function readTurns(state: SessionRegistryState, channel: string): TurnRecord[] {
  return (state.turns.get(channel) ?? []).map(turn => ({ ...turn }));
}

function readConversationHeader(state: SessionRegistryState, channel: string): ConversationHeader | null {
  const header = state.conversations.get(channel);
  return header ? { ...header } : null;
}

/** sessionId → channels whose conversation header references it — the rows the ledger's
 *  `listBySessionIds` would surface, read straight from the state being used. */
function conversationChannelsBySession(state: SessionRegistryState): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const [channel, header] of state.conversations) {
    if (!header.sessionId) continue;
    const channels = index.get(header.sessionId) ?? [];
    channels.push(channel);
    index.set(header.sessionId, channels);
  }
  return index;
}

function* filterLive(
  state: SessionRegistryState,
  predicate: (session: SessionRecord) => boolean,
): Iterable<SessionRecord> {
  for (const record of state.live.values()) {
    if (predicate(record)) yield record;
  }
}

/** Every live session, most recent first, read without touching the file — for a process that is
 *  not the server (the `cortex session` CLI), which must never repair or compact the server's
 *  journal under it. */
export async function readSessionsReadOnly(filePath: string = REGISTRY_FILE): Promise<Session[]> {
  const state = await readSessionRegistryReadOnly(filePath);
  return sortRecent(state.live.values());
}

export const sessionStore = new SessionRegistryRepo();
registerFlushable(sessionStore);
