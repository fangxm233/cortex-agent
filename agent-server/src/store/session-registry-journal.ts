import type { EngineSelection } from '@domain/agents/engine-selection.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { STORE_DIR } from '@core/paths.js';
import { toTurnAnchor, type TurnAnchor } from '@core/types/transcript-anchor.js';
import { connectionForLegacyMode } from '@core/connections-file.js';
import type { AllowedPath } from '@core/types/allowed-path.js';

const REGISTRY_VERSION = 1;
const DEFAULT_YIELD_EVERY = 256;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const REPLACEMENT_CHUNK_CHARS = 1024 * 1024;
const CHANNEL_REGISTRY_FILE = path.join(STORE_DIR, 'channel-registry.json');

export type SessionOrigin = 'direct' | 'thread' | 'scheduled';
export type SessionKind = 'local' | 'scheduled';

export interface SessionDeleteCleanup {
  claudeBackupPaths: string[];
}

export interface PendingSessionDelete {
  session: SessionRecord;
  cleanup: SessionDeleteCleanup;
}

export interface SessionRecord {
  sessionId: string;
  projectId: string;
  channel: string;
  backend: string;
  kind: SessionKind;
  origin: SessionOrigin;
  createdAt: string;
  lastUsedAt: string;
  label: string | null;
  starred?: boolean;
  labelRenamed?: boolean;
  selection: EngineSelection | null;
  /** Read-only legacy data carried verbatim through pre-S10 import/compaction. */
  readonly profileName?: unknown;
  /** The agent template this session runs as — its execution environment (prompt, tools, skills,
   *  rules). Absent/null means the session follows its
   *  channel's selection, and beneath that the global default. */
  agentName?: string | null;
  backendSessionId?: string | null;
  lastReadAt?: string | null;
  scheduleId?: string | null;
  /** The board this session is bound to (at most one); absent/null for ordinary sessions. */
  boardId?: string | null;
  /** The boardId whose `[Board]` prompt block is already in this session's backend history. A
   *  turn injects the block when this differs from `boardId`, so binding mid-session delivers it on
   *  the next turn; compaction clears it, because compaction drops the delivered copy. */
  boardBlockFor?: string | null;
  contextUsage?: unknown;
  /** Team mode: the lead session that owns this worker. Non-null means this session is a worker. */
  teamLeadId?: string | null;
  /** The worker's short name, unique within its lead's team. */
  workerName?: string | null;
  /** What the lead spawned the worker to do: the first line of its spawn prompt, capped. */
  workerBrief?: string | null;
  /** The version of the `[Worker]` rules already in this worker's backend history. A turn re-sends
   *  the block when it differs from the current version; compaction clears it, like `boardBlockFor`. */
  workerBlockFor?: string | null;
  /** Clean mode, fixed at creation: the session runs in its own workspace without Cortex context. */
  clean?: boolean;
  /** A clean session's workspace, the absolute directory its agent runs in. */
  workspaceDir?: string | null;
  /** Paths outside the workspace a clean session may use, as the user authorized them. */
  allowedPaths?: AllowedPath[];
  /** The serialized `allowedPaths` whose `[Authorized Paths]` block is already in this session's
   *  backend history (null: none delivered). A turn re-sends the block when the list differs; the
   *  same marker technique as `boardBlockFor`, cleared by compaction. */
  allowedPathsBlockFor?: string | null;
}

/** Copied VERBATIM from store/conversation-ledger-repo.ts:9-22 (B.T1). The journal owns turn history
 *  now, but must NOT import the ledger module (dependency direction). Keep this in lock-step with the
 *  ledger's LedgerTurn until the ledger is retired in a later task. */
export type TurnStatus = 'processing' | 'completed' | 'superseded';

export interface TurnRecord {
  turnIndex: number;
  userMessageTs: string;
  userMessageText: string;
  statusMessageTs: string | null;
  responseMessageTimestamps: string[];
  executionId: string | null;
  /** Legacy: a full copy of the backend transcript taken at turn start. Superseded by `anchor`;
   *  only startup migration reads it. */
  backupPath: string | null;
  /** Where the turn starts in its backend transcript; rewinding to the turn cuts the file back here.
   *  Absent when none was recorded, and then the turn cannot be rewound to. */
  anchor?: TurnAnchor;
  status: TurnStatus;
  createdAt: string;
  updatedAt: string;
}

/** Per-channel conversation header — the identity of the conversation currently hosted on a channel,
 *  independent of the live session record. Turns live in `turns` keyed by the same channel. Both are
 *  dropped together on `conversation clear` and on `delete-commit` (for every channel bound to the
 *  committed session). `sessionId` is null before the first backend session lands. */
export interface ConversationHeader {
  sessionId: string | null;
  backend: string;
  selection: EngineSelection | null;
  /** Read-only legacy data carried verbatim through pre-S10 import/compaction. */
  readonly profileName?: unknown;
  updatedAt: string;
}

/** Header mutation payload for a `conversation set` event. A key present overwrites; a key absent is
 *  left untouched (the reducer merges onto the previous header, or onto a null base for a new one). */
export type ConversationFields = Partial<Omit<ConversationHeader, 'profileName'>>;

/** Patch payload: only the record keys a `patch` may carry. `sessionId` is identity and
 *  never travels in a patch (the event keys off it). A key set to `null` means "store null"; a key
 *  listed in `unset` is deleted (→ `undefined`); a key in neither is untouched. */
export type SessionPatchFields = Partial<Omit<SessionRecord, 'sessionId' | 'profileName'>>;
export type SessionPatchUnsetKey = keyof SessionPatchFields;

export type SessionRegistryEvent =
  | { v: 1; op: 'put'; id: string; record: SessionRecord }
  | { v: 1; op: 'delete-intent'; id: string; record: SessionRecord; cleanup?: SessionDeleteCleanup }
  | { v: 1; op: 'delete-commit'; id: string }
  | { v: 1; op: 'patch'; id: string; fields: SessionPatchFields; unset?: SessionPatchUnsetKey[] }
  | { v: 1; op: 'bind'; channel: string; sessionId: string }
  | { v: 1; op: 'unbind'; channel: string }
  | { v: 1; op: 'turn'; channel: string; kind: 'begin'; turn: TurnRecord }
  | { v: 1; op: 'turn'; channel: string; kind: 'patch'; turnIndex: number; fields: Partial<TurnRecord> }
  | { v: 1; op: 'turn'; channel: string; kind: 'truncate'; fromIndex: number }
  | { v: 1; op: 'turn'; channel: string; kind: 'clear' }
  | { v: 1; op: 'conversation'; channel: string; kind: 'set'; fields: ConversationFields }
  | { v: 1; op: 'conversation'; channel: string; kind: 'clear' };

export interface SessionRegistryState {
  live: Map<string, SessionRecord>;
  pending: Map<string, PendingSessionDelete>;
  /** channel → sessionId of the conversation session hosted on that channel (an explicit index; a
   *  channel can host several sessions but binds to one at a time). A free map: bind never checks
   *  liveness (an unknown or pending session id may be bound). Cleared on delete-commit. */
  bindings: Map<string, string>;
  /** channel → ordered turn history for the conversation hosted on that channel. Independent of
   *  liveness; dropped on `conversation clear` and on delete-commit (for every bound channel). */
  turns: Map<string, TurnRecord[]>;
  /** channel → conversation header (session identity of the hosted conversation). Dropped with the
   *  turns on `conversation clear` and on delete-commit (for every bound channel). */
  conversations: Map<string, ConversationHeader>;
  eventCount: number;
  fileSize: number;
  /** Journal size right after the last compaction (0 until one runs this process). */
  compactedFileSize: number;
}

export interface SessionRegistryJournalOptions {
  writeAppend?: (handle: fsp.FileHandle, line: string) => Promise<void>;
  shouldCompact?: (stats: { fileSize: number; eventCount: number; liveCount: number }) => boolean;
  onCompact?: () => void;
  yieldEvery?: number;
}

const THREAD_LABEL_RE = /^\[[^\]]+:[^\]]+\]$/;

export function createSessionRegistryState(): SessionRegistryState {
  return {
    live: new Map(),
    pending: new Map(),
    bindings: new Map(),
    turns: new Map(),
    conversations: new Map(),
    eventCount: 0,
    fileSize: 0,
    compactedFileSize: 0,
  };
}

export function legacyPathFor(filePath: string): string {
  return filePath.replace(/\.jsonl$/, '.json');
}

export function legacyBackupPathFor(filePath: string): string {
  return `${legacyPathFor(filePath)}.bak`;
}

/** Origin for records imported from formats that predate the stored `origin` field. */
function deriveLegacySessionOrigin(kind: SessionKind, label: string | null | undefined): SessionOrigin {
  if (kind === 'scheduled') return 'scheduled';
  if (label && THREAD_LABEL_RE.test(label)) return 'thread';
  return 'direct';
}

export function shouldCompactSessionRegistry(
  state: SessionRegistryState,
  options: SessionRegistryJournalOptions,
): boolean {
  const stats = {
    fileSize: state.fileSize,
    eventCount: state.eventCount,
    liveCount: state.live.size,
  };
  if (options.shouldCompact) return options.shouldCompact(stats);
  // Both limits are relative to what a compaction would write back. An absolute limit that the
  // compacted state itself exceeds (many turns per session, or a registry over MAX_FILE_BYTES)
  // would make every later append rewrite the whole file.
  const threshold = Math.max(512, state.live.size * 4, materializedEventCount(state) * 2);
  const sizeLimit = Math.max(MAX_FILE_BYTES, state.compactedFileSize * 2);
  return state.fileSize > sizeLimit || state.eventCount > threshold;
}

/** Number of events `compactSessionRegistry` would write for this state. */
function materializedEventCount(state: SessionRegistryState): number {
  let turns = 0;
  for (const list of state.turns.values()) turns += list.length;
  return state.live.size + state.pending.size + state.bindings.size + state.conversations.size + turns;
}

export async function loadSessionRegistryState(
  filePath: string,
  options: SessionRegistryJournalOptions = {},
): Promise<SessionRegistryState> {
  await ensureJournalAuthority(filePath);
  await truncateUnterminatedTail(filePath);
  return replaySessionRegistry(filePath, options);
}

/** A copy whose maps and turn lists can change without touching `state`'s. Records, turns and headers
 *  are shared: applying an event replaces them, it never edits one in place. */
export function cloneSessionRegistryState(state: SessionRegistryState): SessionRegistryState {
  return {
    ...state,
    live: new Map(state.live),
    pending: new Map(state.pending),
    bindings: new Map(state.bindings),
    turns: new Map(Array.from(state.turns, ([channel, turns]) => [channel, [...turns]])),
    conversations: new Map(state.conversations),
  };
}

/** Validate one event against `state` and apply it in memory only. The caller writes it later with
 *  `commitSessionRegistryEvents`, which is what makes it durable. */
export function stageSessionRegistryEvent(state: SessionRegistryState, event: SessionRegistryEvent): void {
  assertAppendableEvent(state, event);
  applyEvent(state, event);
}

/** Write events that were already validated in order (`stageSessionRegistryEvent`) with one write and
 *  one fsync, then apply them to `state` in one step: whoever reads `state` sees all of them or none,
 *  and never one that is not on disk. A crash mid-write leaves a prefix of whole lines plus a torn
 *  tail that the next load truncates. */
export async function commitSessionRegistryEvents(
  filePath: string,
  state: SessionRegistryState,
  events: SessionRegistryEvent[],
  options: SessionRegistryJournalOptions = {},
): Promise<void> {
  if (events.length === 0) return;
  const text = events.map(event => `${JSON.stringify(event)}\n`).join('');
  const fileSize = await appendLineWithRollback(filePath, text, options.writeAppend);
  for (const event of events) applyEvent(state, event);
  state.eventCount += events.length;
  state.fileSize = fileSize;
}

export async function compactSessionRegistry(
  filePath: string,
  state: SessionRegistryState,
  options: SessionRegistryJournalOptions = {},
): Promise<void> {
  const events = compactedEvents(state);
  await replaceJournalFile(filePath, events);
  state.eventCount = events.length;
  state.fileSize = (await fsp.stat(filePath)).size;
  state.compactedFileSize = state.fileSize;
  options.onCompact?.();
}

function compactedEvents(state: SessionRegistryState): SessionRegistryEvent[] {
  const events: SessionRegistryEvent[] = [];
  for (const record of state.live.values()) events.push(putEvent(record));
  for (const entry of state.pending.values()) events.push(deleteIntentEvent(entry.session, entry.cleanup));
  // Bindings, conversation headers and turns are channel-keyed and re-materialised as-is: bind is a
  // free map (not filtered by liveness), and headers/turns outlive the session record they name.
  // Order: puts → delete-intents → binds → conversation headers → turns.
  for (const [channel, sessionId] of state.bindings) {
    events.push({ v: 1, op: 'bind', channel, sessionId });
  }
  for (const [channel, header] of state.conversations) {
    events.push({ v: 1, op: 'conversation', channel, kind: 'set', fields: header });
  }
  for (const [channel, turns] of state.turns) {
    for (const turn of turns) events.push({ v: 1, op: 'turn', channel, kind: 'begin', turn });
  }
  return events;
}

function putEvent(record: SessionRecord): SessionRegistryEvent {
  return { v: 1, op: 'put', id: record.sessionId, record };
}

function deleteIntentEvent(record: SessionRecord, cleanup: SessionDeleteCleanup): SessionRegistryEvent {
  return { v: 1, op: 'delete-intent', id: record.sessionId, record, cleanup };
}

async function ensureJournalAuthority(filePath: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const journal = await statOrNull(filePath);
  const legacyPath = legacyPathFor(filePath);
  const legacy = await statOrNull(legacyPath);
  if (journal && legacy && journal.size === 0 && legacy.size > 0) {
    throw new Error(`Empty JSONL hides non-empty legacy registry: ${filePath}`);
  }
  if (journal) return;
  if (legacy) return migrateLegacyRegistry(filePath, legacyPath);
  await fsp.writeFile(filePath, '', { flag: 'a' });
}

async function migrateLegacyRegistry(filePath: string, legacyPath: string): Promise<void> {
  const raw = JSON.parse(await fsp.readFile(legacyPath, 'utf8')) as unknown;
  const state = createSessionRegistryState();
  for (const record of await legacySessions(raw)) applyPut(state, record);
  await writeLegacyBackup(legacyPath, legacyBackupPathFor(filePath));
  await replaceJournalFile(filePath, compactedEvents(state));
}

async function writeLegacyBackup(source: string, target: string): Promise<void> {
  const resolved = await uniqueBackupPath(target);
  await fsp.copyFile(source, resolved, fs.constants.COPYFILE_EXCL);
}

async function uniqueBackupPath(target: string): Promise<string> {
  if (await statOrNull(target) === null) return target;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = `${target}.${stamp}.${attempt + 1}`;
    if (await statOrNull(candidate) === null) return candidate;
  }
  throw new Error(`Could not allocate session registry backup path: ${target}`);
}

async function legacySessions(raw: unknown): Promise<SessionRecord[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('legacy session registry must be a plain object');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return [];
  const format = detectLegacyFormat(entries);
  return format === 'new' ? newFormatSessions(entries) : await oldFormatSessions(entries);
}

function detectLegacyFormat(entries: Array<[string, unknown]>): 'new' | 'old' {
  let sawNew = false;
  let sawOld = false;
  for (const [, value] of entries) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('legacy session registry entries must be objects');
    }
    const record = value as Record<string, unknown>;
    const hasName = Object.hasOwn(record, 'name');
    const hasSessionId = Object.hasOwn(record, 'sessionId');
    if (hasName) sawNew = true;
    else if (hasSessionId) sawOld = true;
    else throw new Error('legacy session registry entry format is unrecognizable');
    if (sawNew && sawOld) throw new Error('legacy session registry mixes old and new formats');
  }
  return sawNew ? 'new' : 'old';
}

function newFormatSessions(entries: Array<[string, unknown]>): SessionRecord[] {
  return entries.map(([id, value]) => {
    const row = value as Record<string, unknown>;
    const kind = toKindValue(row.kind);
    const label = toNullableString(row.label);
    return assertSessionRecord(row.origin === undefined ? { ...row, origin: deriveLegacySessionOrigin(kind, label) } : row, id);
  });
}

async function oldFormatSessions(entries: Array<[string, unknown]>): Promise<SessionRecord[]> {
  const channelMap = await loadChannelReverseMap();
  const dedup = new Map<string, SessionRecord>();
  for (const [, value] of entries) storeLegacyRecord(dedup, channelMap, value);
  return Array.from(dedup.values());
}

async function loadChannelReverseMap(): Promise<Record<string, string>> {
  try {
    const raw = JSON.parse(await fsp.readFile(CHANNEL_REGISTRY_FILE, 'utf8')) as Record<string, string>;
    return Object.fromEntries(Object.entries(raw).map(([project, channel]) => [channel, project]));
  } catch {
    return {};
  }
}

function storeLegacyRecord(
  dedup: Map<string, SessionRecord>,
  channelMap: Record<string, string>,
  value: unknown,
): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('legacy session registry entries must be objects');
  }
  const raw = value as Record<string, unknown>;
  const id = toStringValue(raw.sessionId);
  const next = normalizeLegacyRecord(channelMap, raw);
  const prev = dedup.get(id);
  if (!prev || prev.lastUsedAt <= next.lastUsedAt) dedup.set(id, next);
}

function normalizeLegacyRecord(
  channelMap: Record<string, string>,
  raw: Record<string, unknown>,
): SessionRecord {
  const kind = raw.kind === 'scheduled' ? 'scheduled' : 'local';
  const label = toNullableString(raw.label);
  return {
    sessionId: String(raw.sessionId),
    projectId: channelMap[toStringValue(raw.channel)] || 'general',
    channel: toStringValue(raw.channel),
    backend: toStringValue(raw.backend),
    kind,
    origin: deriveLegacySessionOrigin(kind, label),
    createdAt: toStringValue(raw.createdAt),
    lastUsedAt: toStringValue(raw.lastUsedAt),
    label,
    selection: toSelection(raw.selection),
    ...(raw.profileName !== undefined ? { profileName: raw.profileName } : {}),
    agentName: toOptionalNullableString(raw.agentName),
    backendSessionId: toOptionalNullableString(raw.backendSessionId),
    lastReadAt: toOptionalNullableString(raw.lastReadAt),
    scheduleId: toOptionalNullableString(raw.scheduleId),
    contextUsage: raw.contextUsage,
  };
}

async function replaySessionRegistry(
  filePath: string,
  options: SessionRegistryJournalOptions,
): Promise<SessionRegistryState> {
  const state = createSessionRegistryState();
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let count = 0;
  for await (const line of lines) {
    count += 1;
    applyEvent(state, parseEventLine(line, count));
    if (count % (options.yieldEvery ?? DEFAULT_YIELD_EVERY) === 0) await yieldControl();
  }
  state.eventCount = count;
  state.fileSize = (await fsp.stat(filePath)).size;
  return state;
}

/**
 * The registry as a process other than the server reads it (a CLI). Nothing is written — no legacy
 * migration, no tail repair — and a last line the server is still appending is skipped rather than
 * fatal. A missing file reads as empty.
 */
export async function readSessionRegistryReadOnly(filePath: string): Promise<SessionRegistryState> {
  const state = createSessionRegistryState();
  if (await statOrNull(filePath) === null) return state;
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let previous: string | null = null;
  let lineNo = 0;
  for await (const line of lines) {
    if (previous !== null) applyEvent(state, parseEventLine(previous, lineNo));
    previous = line;
    lineNo += 1;
  }
  if (previous) applyTornTail(state, previous, lineNo);
  return state;
}

function applyTornTail(state: SessionRegistryState, line: string, lineNo: number): void {
  try { applyEvent(state, parseEventLine(line, lineNo)); } catch { /* still being appended */ }
}

function parseEventLine(line: string, lineNo: number): SessionRegistryEvent {
  if (!line) throw new Error(`Malformed session registry line ${lineNo}: empty line`);
  let raw: unknown;
  try { raw = JSON.parse(line); }
  catch { throw new Error(`Malformed session registry line ${lineNo}`); }
  return normalizeEvent(raw, lineNo);
}

function normalizeEvent(raw: unknown, lineNo: number): SessionRegistryEvent {
  const row = raw as Record<string, unknown>;
  const version = row?.v;
  const op = row?.op;
  if (version !== REGISTRY_VERSION) throw new Error(`Unknown session registry version at line ${lineNo}`);
  if (op === 'put') { const id = requireId(row, lineNo); return { v: 1, op, id, record: assertSessionRecord(row.record, id) }; }
  if (op === 'delete-intent') {
    const id = requireId(row, lineNo);
    return { v: 1, op, id, record: assertSessionRecord(row.record, id), cleanup: normalizeDeleteCleanup(row.cleanup) };
  }
  if (op === 'delete-commit') return { v: 1, op, id: requireId(row, lineNo) };
  if (op === 'patch') return normalizePatchEvent(row, lineNo);
  if (op === 'bind') return normalizeBindEvent(row, lineNo);
  if (op === 'unbind') return { v: 1, op: 'unbind', channel: requireField(row, 'channel', lineNo) };
  if (op === 'conversation') return normalizeConversationEvent(row, lineNo);
  if (op === 'turn') return normalizeTurnEvent(row, lineNo);
  throw new Error(`Unknown session registry op at line ${lineNo}`);
}

function requireId(row: Record<string, unknown>, lineNo: number): string {
  const id = row?.id;
  if (typeof id !== 'string' || !id) throw new Error(`Malformed session registry id at line ${lineNo}`);
  return id;
}

function requireField(row: Record<string, unknown>, key: string, lineNo: number): string {
  const value = row?.[key];
  if (typeof value !== 'string' || !value) throw new Error(`Malformed session registry ${key} at line ${lineNo}`);
  return value;
}

function normalizePatchEvent(row: Record<string, unknown>, lineNo: number): SessionRegistryEvent {
  const id = requireId(row, lineNo);
  const fields = assertPatchFields(row.fields);
  if (Array.isArray(row.unset) && row.unset.includes('profileName')) Object.assign(fields, { profileName: undefined });
  return { v: 1, op: 'patch', id, fields, ...normalizeUnset(row.unset, lineNo) };
}

function normalizeUnset(raw: unknown, lineNo: number): { unset?: SessionPatchUnsetKey[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) throw new Error(`Invalid session registry patch unset at line ${lineNo}`);
  const keys = raw.map(value => (typeof value === 'string' ? patchKeyOf(value) : value));
  if (keys.some(key => key !== null && !PATCH_KEY_SET.has(key as string))) {
    throw new Error(`Invalid session registry patch unset at line ${lineNo}`);
  }
  const unset = keys.filter((key): key is SessionPatchUnsetKey => key !== null);
  return unset.length ? { unset } : {};
}

function normalizeBindEvent(row: Record<string, unknown>, lineNo: number): SessionRegistryEvent {
  return {
    v: 1,
    op: 'bind',
    channel: requireField(row, 'channel', lineNo),
    sessionId: requireField(row, 'sessionId', lineNo),
  };
}

function normalizeTurnEvent(row: Record<string, unknown>, lineNo: number): SessionRegistryEvent {
  const channel = requireField(row, 'channel', lineNo);
  const kind = row?.kind;
  if (kind === 'begin') return { v: 1, op: 'turn', channel, kind, turn: assertTurnRecord(row.turn) };
  if (kind === 'patch') return { v: 1, op: 'turn', channel, kind, turnIndex: toNumberValue(row.turnIndex), fields: assertPartialTurn(row.fields) };
  if (kind === 'truncate') return { v: 1, op: 'turn', channel, kind, fromIndex: toNumberValue(row.fromIndex) };
  if (kind === 'clear') return { v: 1, op: 'turn', channel, kind };
  throw new Error(`Unknown session registry turn kind at line ${lineNo}`);
}

function normalizeConversationEvent(row: Record<string, unknown>, lineNo: number): SessionRegistryEvent {
  const channel = requireField(row, 'channel', lineNo);
  const kind = row?.kind;
  if (kind === 'set') return { v: 1, op: 'conversation', channel, kind, fields: assertConversationFields(row.fields) };
  if (kind === 'clear') return { v: 1, op: 'conversation', channel, kind };
  throw new Error(`Unknown session registry conversation kind at line ${lineNo}`);
}

function normalizeDeleteCleanup(raw: unknown): SessionDeleteCleanup {
  if (raw === undefined) return { claudeBackupPaths: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid session registry delete cleanup');
  }
  const paths = (raw as Record<string, unknown>).claudeBackupPaths;
  if (!Array.isArray(paths) || paths.some((value) => typeof value !== 'string')) {
    throw new Error('Invalid session registry Claude backup paths');
  }
  return { claudeBackupPaths: [...new Set(paths)] };
}

function assertSessionRecord(raw: unknown, expectedId: string): SessionRecord {
  const row = raw as Record<string, unknown>;
  const record = {
    sessionId: toStringValue(row?.sessionId),
    projectId: toStringValue(row?.projectId),
    channel: toStringValue(row?.channel),
    backend: toStringValue(row?.backend),
    kind: toKindValue(row?.kind),
    origin: toOriginValue(row?.origin),
    createdAt: toStringValue(row?.createdAt),
    lastUsedAt: toStringValue(row?.lastUsedAt),
    label: toNullableString(row?.label),
    starred: toOptionalBoolean(row?.starred),
    labelRenamed: toOptionalBoolean(row?.labelRenamed),
    selection: toSelection(row?.selection),
    ...(row?.profileName !== undefined ? { profileName: row.profileName } : {}),
    agentName: toOptionalNullableString(row?.agentName),
    backendSessionId: toOptionalNullableString(row?.backendSessionId),
    lastReadAt: toOptionalNullableString(row?.lastReadAt),
    scheduleId: toOptionalNullableString(row?.scheduleId),
    boardId: toOptionalNullableString(row?.boardId ?? row?.commissionId),
    boardBlockFor: toOptionalNullableString(row?.boardBlockFor ?? row?.commissionBlockFor),
    contextUsage: row?.contextUsage,
    teamLeadId: toOptionalNullableString(row?.teamLeadId),
    workerName: toOptionalNullableString(row?.workerName),
    workerBrief: toOptionalNullableString(row?.workerBrief),
    workerBlockFor: toOptionalNullableString(row?.workerBlockFor),
    clean: toOptionalBoolean(row?.clean),
    workspaceDir: toOptionalNullableString(row?.workspaceDir),
    allowedPaths: toOptionalAllowedPaths(row?.allowedPaths),
    allowedPathsBlockFor: toOptionalNullableString(row?.allowedPathsBlockFor),
  } satisfies SessionRecord;
  if (record.selection) delete record.profileName;
  return assertRecordId(record, expectedId);
}

function assertRecordId(record: SessionRecord, expectedId: string): SessionRecord {
  if (record.sessionId !== expectedId) throw new Error(`Session registry record id mismatch for ${expectedId}`);
  return record;
}

function toStringValue(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid session registry string field');
  return value;
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new Error('Invalid session registry nullable string');
  return value;
}

function toSelection(value: unknown): EngineSelection | null {
  if (value === null || value === undefined) return null;
  const row = value as Record<string, unknown>;
  if (row.backend !== 'claude' && row.backend !== 'pi') throw new Error('Invalid session registry selection backend');
  return {
    backend: row.backend,
    provider: toTurnNullableString(row.provider),
    model: toStringValue(row.model),
    thinking: toTurnNullableString(row.thinking),
    connection: selectionConnection(row),
  };
}

/** A row written before connections replaced gateway modes still names its route as `mode`. */
function selectionConnection(row: Record<string, unknown>): string | null {
  if (row.backend !== 'claude') return null;
  return 'connection' in row ? toTurnNullableString(row.connection) : connectionForLegacyMode('claude', row.mode);
}

function toOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error('Invalid session registry boolean field');
  return value;
}

function toOptionalNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return toNullableString(value);
}

function toOptionalAllowedPaths(value: unknown): AllowedPath[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('Invalid session registry allowed paths');
  return value.map(toAllowedPath);
}

function toAllowedPath(value: unknown): AllowedPath {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row !== 'object' || typeof row.path !== 'string' || typeof row.write !== 'boolean') {
    throw new Error('Invalid session registry allowed path');
  }
  if (row.device === undefined) return { path: row.path, write: row.write };
  return { device: toStringValue(row.device), path: row.path, write: row.write };
}

function toKindValue(value: unknown): SessionKind {
  if (value === 'local' || value === 'scheduled') return value;
  throw new Error('Invalid session registry kind');
}

function toOriginValue(value: unknown): SessionOrigin {
  if (value === 'direct' || value === 'thread' || value === 'scheduled') return value;
  throw new Error('Invalid session registry origin');
}

function toNumberValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid session registry number field');
  return value;
}

/** Strict nullable string for turn fields: `null` stays null, a string stays a string, anything
 *  else (including undefined) is rejected. Unlike `toNullableString`, `''` is preserved. */
function toTurnNullableString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  throw new Error('Invalid session registry turn nullable string');
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new Error('Invalid session registry string array');
  }
  return [...(value as string[])];
}

function toTurnStatus(value: unknown): TurnStatus {
  if (value === 'processing' || value === 'completed' || value === 'superseded') return value;
  throw new Error('Invalid session registry turn status');
}

/** Whitelist for the `patch` payload. Every field a record can carry (minus identity) has a strict
 *  converter here; a key not listed is DROPPED on replay (§8.1). */
const PATCH_FIELD_READERS: { [K in SessionPatchUnsetKey]: (value: unknown) => SessionRecord[K] } = {
  projectId: toStringValue,
  channel: toStringValue,
  backend: toStringValue,
  kind: toKindValue,
  origin: toOriginValue,
  createdAt: toStringValue,
  lastUsedAt: toStringValue,
  label: toNullableString,
  starred: toOptionalBoolean,
  labelRenamed: toOptionalBoolean,
  selection: toSelection,
  agentName: toOptionalNullableString,
  backendSessionId: toOptionalNullableString,
  lastReadAt: toOptionalNullableString,
  scheduleId: toOptionalNullableString,
  boardId: toOptionalNullableString,
  boardBlockFor: toOptionalNullableString,
  contextUsage: value => value,
  teamLeadId: toOptionalNullableString,
  workerName: toOptionalNullableString,
  workerBrief: toOptionalNullableString,
  workerBlockFor: toOptionalNullableString,
  clean: toOptionalBoolean,
  workspaceDir: toOptionalNullableString,
  allowedPaths: toOptionalAllowedPaths,
  allowedPathsBlockFor: toOptionalNullableString,
};

/** Every key a `patch` may carry, derived from the exhaustive reader table so the WRITER (repo
 *  `diffRecord`) and the READER can never disagree: adding a field to SessionRecord without a
 *  reader is a compile error above, and the writer picks it up from here automatically. */
export const PATCH_KEYS = Object.keys(PATCH_FIELD_READERS) as SessionPatchUnsetKey[];
const PATCH_KEY_SET = new Set<string>(PATCH_KEYS);

/** Patch keys written by earlier versions. Journals keep them until compaction, so replay maps them
 *  onto current fields (null: dropped). A record row is mapped the same way in assertSessionRecord.
 *  A legacy `commissionBlockFor` holds `active:<id>`, which never equals a boardId, so such a session
 *  receives the [Board] block once. `workerRetiredAt` went when workers began folding by idle time;
 *  `browser` held a per-session browser opt-in that no longer exists. */
const LEGACY_PATCH_KEYS: Readonly<Record<string, SessionPatchUnsetKey | null>> = {
  commissionId: 'boardId',
  commissionBlockFor: 'boardBlockFor',
  commissionDraft: null,
  workerRetiredAt: null,
  profileName: null,
  browser: null,
};

function patchKeyOf(key: string): SessionPatchUnsetKey | null {
  return Object.hasOwn(LEGACY_PATCH_KEYS, key) ? LEGACY_PATCH_KEYS[key] : key as SessionPatchUnsetKey;
}

function assertPatchFields(raw: unknown): SessionPatchFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid session registry patch fields');
  const row = raw as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const rawKey of Object.keys(row)) {
    if (rawKey === 'profileName') { fields[rawKey] = row[rawKey]; continue; }
    const key = patchKeyOf(rawKey);
    if (key === null) continue;
    if (key !== rawKey && Object.hasOwn(row, key)) continue;
    const reader = PATCH_FIELD_READERS[key as SessionPatchUnsetKey];
    if (!reader) throw new Error(`Unknown session registry patch field: ${rawKey}`);
    fields[key] = reader(row[rawKey]);
  }
  return fields as SessionPatchFields;
}

function assertTurnRecord(raw: unknown): TurnRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid session registry turn record');
  const row = raw as Record<string, unknown>;
  return {
    turnIndex: toNumberValue(row.turnIndex),
    userMessageTs: toStringValue(row.userMessageTs),
    userMessageText: toStringValue(row.userMessageText),
    statusMessageTs: toTurnNullableString(row.statusMessageTs),
    responseMessageTimestamps: toStringArray(row.responseMessageTimestamps),
    executionId: toTurnNullableString(row.executionId),
    backupPath: toTurnNullableString(row.backupPath),
    ...withAnchor(row.anchor),
    status: toTurnStatus(row.status),
    createdAt: toStringValue(row.createdAt),
    updatedAt: toStringValue(row.updatedAt),
  };
}

function withAnchor(value: unknown): Pick<TurnRecord, 'anchor'> {
  const anchor = toTurnAnchor(value);
  return anchor ? { anchor } : {};
}

const TURN_FIELD_READERS: { [K in keyof TurnRecord]: (value: unknown) => TurnRecord[K] } = {
  turnIndex: toNumberValue,
  userMessageTs: toStringValue,
  userMessageText: toStringValue,
  statusMessageTs: toTurnNullableString,
  responseMessageTimestamps: toStringArray,
  executionId: toTurnNullableString,
  backupPath: toTurnNullableString,
  anchor: toTurnAnchor,
  status: toTurnStatus,
  createdAt: toStringValue,
  updatedAt: toStringValue,
};

function assertPartialTurn(raw: unknown): Partial<TurnRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid session registry turn patch');
  const row = raw as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    const reader = TURN_FIELD_READERS[key as keyof TurnRecord];
    if (!reader) throw new Error(`Unknown session registry turn field: ${key}`);
    fields[key] = reader(row[key]);
  }
  return fields as Partial<TurnRecord>;
}

/** Whitelist for the `conversation set` payload. A key not listed is DROPPED on replay (the same
 *  trap that silently lost fields, §8.1) — keep in lock-step with the header. */
const CONVERSATION_FIELD_READERS: { [K in keyof ConversationFields]: (value: unknown) => ConversationHeader[K] } = {
  sessionId: toTurnNullableString,
  backend: toStringValue,
  selection: toSelection,
  updatedAt: toStringValue,
};

function assertConversationFields(raw: unknown): ConversationFields {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid session registry conversation fields');
  const row = raw as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    if (key === 'profileName') { fields[key] = row[key]; continue; }
    const reader = CONVERSATION_FIELD_READERS[key as keyof ConversationFields];
    if (key === 'sessionName') continue; // Retired display-only field.
    if (!reader) throw new Error(`Unknown session registry conversation field: ${key}`);
    fields[key] = reader(row[key]);
  }
  return fields as ConversationFields;
}

function assertAppendableEvent(state: SessionRegistryState, event: SessionRegistryEvent): void {
  if (event.op === 'put') assertPutAllowed(state, event.record);
  if (event.op === 'delete-intent') assertDeleteIntentAppendable(state, event.record);
  if (event.op === 'delete-commit') assertDeleteCommitAllowed(state, event.id);
  if (event.op === 'patch') assertPatchAppendable(state, event.id);
  // bind / turn / conversation carry no liveness guard: they are channel-scoped and may reference a
  // session that is unknown, pending, or already gone (the free-map contract, §1).
}

function assertPatchAppendable(state: SessionRegistryState, sessionId: string): void {
  if (!state.live.has(sessionId)) throw new Error(`Patch for non-live session: ${sessionId}`);
}

function assertPutAllowed(state: SessionRegistryState, record: SessionRecord): void {
  if (state.pending.has(record.sessionId)) {
    throw new Error(`Cannot revive pending-deletion session: ${record.sessionId}`);
  }
}

function assertDeleteIntentAppendable(state: SessionRegistryState, record: SessionRecord): void {
  const live = state.live.get(record.sessionId);
  if (!live) throw new Error(`Delete intent for missing session: ${record.sessionId}`);
}

function assertDeleteCommitAllowed(state: SessionRegistryState, sessionId: string): void {
  if (!state.pending.has(sessionId)) throw new Error(`Delete commit for missing intent: ${sessionId}`);
}

function applyEvent(state: SessionRegistryState, event: SessionRegistryEvent): void {
  if (event.op === 'put') return applyPut(state, event.record);
  if (event.op === 'delete-intent') return applyDeleteIntent(state, event.record, event.cleanup);
  if (event.op === 'delete-commit') return applyDeleteCommit(state, event.id);
  if (event.op === 'patch') return applyPatch(state, event);
  if (event.op === 'bind') return applyBind(state, event.channel, event.sessionId);
  if (event.op === 'unbind') return applyUnbind(state, event.channel);
  if (event.op === 'conversation') return applyConversation(state, event);
  applyTurn(state, event);
}

/** Lenient replay: a patch whose session is no longer live (deleted later, or a torn compaction
 *  reorder) is skipped rather than thrown — the strict guard lives in the append path. */
function applyPatch(state: SessionRegistryState, event: Extract<SessionRegistryEvent, { op: 'patch' }>): void {
  const record = state.live.get(event.id);
  if (!record) return;
  const next = { ...record, ...event.fields } as Record<string, unknown>;
  for (const key of event.unset ?? []) delete next[key];
  if (next.selection || next.profileName === undefined) delete next.profileName;
  state.live.set(event.id, next as unknown as SessionRecord);
}

/** Free-map bind: never gated on liveness — a channel may bind to an unknown, pending, or already
 *  committed session id, and it simply stays until unbind or delete-commit. */
function applyBind(state: SessionRegistryState, channel: string, sessionId: string): void {
  state.bindings.set(channel, sessionId);
}

function applyUnbind(state: SessionRegistryState, channel: string): void {
  state.bindings.delete(channel);
}

/** Channel-keyed turns: independent of the session record. `clear` drops the channel's list. */
function applyTurn(state: SessionRegistryState, event: Extract<SessionRegistryEvent, { op: 'turn' }>): void {
  const turns = state.turns.get(event.channel) ?? [];
  if (event.kind === 'begin') {
    turns.push(event.turn);
    state.turns.set(event.channel, turns);
  } else if (event.kind === 'patch') {
    const idx = turns.findIndex(turn => turn.turnIndex === event.turnIndex);
    if (idx >= 0) turns[idx] = { ...turns[idx], ...event.fields };
  } else if (event.kind === 'truncate') {
    state.turns.set(event.channel, turns.filter(turn => turn.turnIndex < event.fromIndex));
  } else {
    state.turns.delete(event.channel);
  }
}

/** Channel-keyed conversation header. `set` merges the payload onto the previous header (or onto a
 *  null base if the channel had none); `clear` drops the header. */
function applyConversation(state: SessionRegistryState, event: Extract<SessionRegistryEvent, { op: 'conversation' }>): void {
  if (event.kind === 'clear') {
    state.conversations.delete(event.channel);
    return;
  }
  const base: ConversationHeader = state.conversations.get(event.channel)
    ?? { sessionId: null, backend: '', selection: null, updatedAt: '' };
  const next = { ...base, ...event.fields };
  if (next.selection) delete next.profileName;
  state.conversations.set(event.channel, next);
}

function applyPut(state: SessionRegistryState, record: SessionRecord): void {
  assertPutAllowed(state, record);
  state.live.set(record.sessionId, record);
}

function applyDeleteIntent(
  state: SessionRegistryState,
  record: SessionRecord,
  cleanup: SessionDeleteCleanup = { claudeBackupPaths: [] },
): void {
  state.live.delete(record.sessionId);
  state.pending.set(record.sessionId, { session: record, cleanup });
}

function applyDeleteCommit(state: SessionRegistryState, sessionId: string): void {
  assertDeleteCommitAllowed(state, sessionId);
  state.pending.delete(sessionId);
  // A committed session keeps nothing on any channel bound to it: binding, turn history and the
  // conversation header are all dropped together (§1, §3). Unbind alone never touches turns/header.
  for (const [channel, boundId] of state.bindings) {
    if (boundId !== sessionId) continue;
    state.bindings.delete(channel);
    state.turns.delete(channel);
    state.conversations.delete(channel);
  }
}

async function appendLineWithRollback(
  filePath: string,
  line: string,
  writer: SessionRegistryJournalOptions['writeAppend'],
): Promise<number> {
  const handle = await fsp.open(filePath, 'a+');
  const size = (await handle.stat()).size;
  try {
    await (writer ? writer(handle, line) : handle.writeFile(line, 'utf8'));
    await handle.sync();
    return (await handle.stat()).size;
  } catch (error) {
    await handle.truncate(size);
    await handle.sync();
    throw error;
  } finally {
    await handle.close();
  }
}

async function replaceJournalFile(filePath: string, events: SessionRegistryEvent[]): Promise<void> {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeReplacementFile(tmp, events);
    await fsp.rename(tmp, filePath);
    await syncParentDir(filePath);
  } catch (error) {
    await removeIfExists(tmp);
    throw error;
  }
}

async function writeReplacementFile(tmp: string, events: SessionRegistryEvent[]): Promise<void> {
  const handle = await fsp.open(tmp, 'w');
  try {
    let chunk: string[] = [];
    let chunkBytes = 0;
    for (const event of events) {
      const line = `${JSON.stringify(event)}\n`;
      chunk.push(line);
      chunkBytes += line.length;
      if (chunkBytes < REPLACEMENT_CHUNK_CHARS) continue;
      await handle.writeFile(chunk.join(''), 'utf8');
      chunk = [];
      chunkBytes = 0;
    }
    if (chunk.length) await handle.writeFile(chunk.join(''), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncParentDir(filePath: string): Promise<void> {
  // Windows rejects fsync on a directory handle with EPERM; NTFS journals the rename itself.
  if (process.platform === 'win32') return;
  const handle = await fsp.open(path.dirname(filePath), 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeIfExists(filePath: string): Promise<void> {
  try {
    await fsp.rm(filePath, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function truncateUnterminatedTail(filePath: string): Promise<void> {
  const handle = await fsp.open(filePath, 'r+');
  try {
    const size = (await handle.stat()).size;
    const nextSize = await truncatedSize(handle, size);
    if (nextSize === size) return;
    await handle.truncate(nextSize);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function truncatedSize(handle: fsp.FileHandle, size: number): Promise<number> {
  if (size === 0) return 0;
  const tail = Buffer.alloc(Math.min(size, 4096));
  await handle.read(tail, 0, tail.length, size - tail.length);
  if (tail[tail.length - 1] === 0x0a) return size;
  const newline = tail.lastIndexOf(0x0a);
  if (newline >= 0) return size - tail.length + newline + 1;
  return findTruncationOffset(handle, size - tail.length);
}

async function findTruncationOffset(handle: fsp.FileHandle, offset: number): Promise<number> {
  let cursor = offset;
  while (cursor > 0) {
    const chunkSize = Math.min(cursor, 4096);
    const chunk = Buffer.alloc(chunkSize);
    cursor -= chunkSize;
    await handle.read(chunk, 0, chunkSize, cursor);
    const newline = chunk.lastIndexOf(0x0a);
    if (newline >= 0) return cursor + newline + 1;
  }
  return 0;
}

async function statOrNull(filePath: string): Promise<fs.Stats | null> {
  try { return await fsp.stat(filePath); }
  catch { return null; }
}

async function yieldControl(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}
