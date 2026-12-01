import type {
  AuthNoticeAction,
  ChatNoticeLevel,
  DecisionItem,
  NoticeAction,
  SystemTurnOrigin,
  TranscriptInteractionDetail,
} from '@cortex-agent/ui-contract';
import type { AttachmentMeta as Attachment } from '@/features/attachments/types';
import type { ToolCallImage } from '@/features/session/composer/chat-content';
import { systemOriginDisplay } from './system-origin';
import type { BoardActionRow } from './board-rows';
import type { TeamChatRow } from './team-rows';
import type { WaitpointRow } from './wait-rows';

// The chat-row model the transcript builder produces, and the queries both streams run over it.

export interface DebugToolDetail {
  toolRef?: string;
  toolInput?: unknown;
  toolResult?: { content: string; isError: boolean };
  overCharacterThreshold?: true;
}

export interface ToolCallEntry {
  kind: string;
  input: string;
  /** The call's own `description` argument: what the agent says the call is doing. */
  description?: string;
  /** A thought in an ordered tool run; input carries its markdown, not a tool argument. */
  thinking?: true;
  /** The thought still being written (the streaming preview), always the run's last entry. */
  preview?: true;
  /** The images the call's result carried; absent for every other call. */
  images?: ToolCallImage[];
  debug?: DebugToolDetail;
}

/** `key`: the row's React identity — the absolute row of the message it came from (the first
 *  one, for a run of tool calls), so it survives older history landing above it. Rows the live tail
 *  produced carry the row they are expected to land at. See `chatRowKey`. */
export type ChatRow = ChatRowBody & { key?: string };

type ChatRowBody =
  | { kind: 'divider'; text: string }
  | { kind: 'thinking'; text: string; preview?: true }
  // `turnIndex` is the rewind anchor (sessions.rewind) — absent on live-tail rows (not editable
  // until the transcript reconciles). `edited` backs the「已编辑」badge + original-message card;
  // `ts` backs its HH:MM stamp. `pending` marks a message written to the backend but not yet read
  // by the model: it renders in dimmed ink, pinned below everything the agent is currently saying.
  // `systemOrigin` marks a turn Cortex authored rather than the human (a resume signal, a task or
  // thread callback, a subtask's question, a backgrounded agent's result). Such a row is NOT a
  // user bubble: the stream renders it as a one-line hint, it offers no copy/edit/rewind (there is
  // no human message to rewind to) and it raises no nav-rail mark.
  // `unsent` marks a pending row whose run was stopped before the model read it; `pendingId` is what
  // resending or editing it names. `debug.promptRef` names its DEBUG prompt, fetched when opened.
  | { kind: 'user'; text: string; attachments?: Attachment[]; turnIndex?: number; ts?: string; edited?: { originalText: string; originalTs: string }; pending?: boolean; unsent?: boolean; pendingId?: string; systemOrigin?: SystemTurnOrigin; debug?: { promptRef: string } }
  // `count` is the number of calls. A run of consecutive calls splits wherever it switches between
  // calls whose result carried images and the rest — see `flushTools`.
  | { kind: 'tools'; count: number; calls: ToolCallEntry[] }
  // `attachments` carries agent-sent files (20a) — rendered as left-aligned file cards under the text.
  // `preview` marks the ONE row that is the block being written right now (the token-level
  // accumulation), as opposed to a message the backend has committed. `streaming` cannot express
  // this: the idle heuristic also flags the last COMPLETE assistant row for a couple of seconds
  // after the final event. Only a preview row is paced by the smooth reveal — pacing a settled
  // message would re-type text the reader has already seen and leave it animating past turn end.
  // `decisions` carries agent-announced decision cards (send_decision) — rendered as compact
  // expandable cards under the text, one per decision.
  | { kind: 'assistant'; text: string; streaming: boolean; ts?: string; attachments?: Attachment[]; decisions?: DecisionItem[]; preview?: true }
  | { kind: 'notice'; level: ChatNoticeLevel; text: string; noticeAction?: NoticeAction; authAction?: AuthNoticeAction }
  // `detail` carries the structured interaction entity (pending cards render actionable);
  // absent on legacy rows, which render the old subtype-driven summary.
  | { kind: 'interaction'; subtype: string; text: string; detail?: TranscriptInteractionDetail; ts?: string | null }
  // Everything one native subagent produced under a single `Agent`/`Task` call, collapsed into one
  // block so its working notes and tool calls stop interleaving with the main agent's. The block
  // sits exactly where the spawning call happened, and REPLACES that call's chip — the header says
  // what was asked for. `children` is an ordinary ChatRow list, rendered by the same renderer.
  // Explicit per-child lifecycle wins; only legacy histories use parent-turn heuristics.
  // `model` is what actually answered, not what was requested: the CLI ships no `subagent_model`,
  // so it comes off `message.model` of the subagent's own messages and is therefore null until the
  // subagent has said something — the anchor alone cannot know it. `clean` marks a child that ran
  // in its own workspace without project context.
  | { kind: 'subagent'; id: string; agentType: string | null; description: string | null;
      prompt: string | null; model: string | null; status: 'running' | 'done'; toolCount: number; children: ChatRow[];
      hasDetails?: boolean; detailMode?: 'lazy'; clean?: boolean }
  // Team mode, in a lead's chat: one lead action on a worker (spawn / send / answer / stop), lifted
  // out of the tool-chip run, and one card per consecutive run of worker traffic. See team-rows.
  | TeamChatRow
  // A board_open call: a card for a board it created, one line for one it attached to. See board-rows.
  | BoardActionRow
  // A wait_create call: the waitpoint the turn ends on. See wait-rows.
  | WaitpointRow;

/** A row's React identity in a rendered list. Rows with an identity of their own keep it; the rest
 *  go by `key`, and only a row built without one falls back to its position. */
export function chatRowKey(row: ChatRow, index: number): string {
  if (row.kind === 'interaction' && row.detail) return `int-${row.detail.id}`;
  if (row.kind === 'subagent') return `sub-${row.id}`;
  if (row.kind === 'team-updates') return `team-${row.id}`;
  return row.key ?? `i${index}`;
}

/**
 * What an edit at `rowIndex` (a user row) would discard: the count of assistant replies and tool
 * calls after that row. Backs the「发送后回退其后 N 条回复 · M 次工具调用作废」line (desktop 23a)
 * and the mobile「将被回退 · N 条回复 · M 次工具调用」badge (7b).
 */
export function rewindStats(rows: ChatRow[], rowIndex: number): { replies: number; toolCalls: number } {
  let replies = 0;
  let toolCalls = 0;
  for (let i = rowIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind === 'assistant') replies++;
    else if (r.kind === 'tools') toolCalls += r.count;
    else if (r.kind === 'team-action' || r.kind === 'board-action' || r.kind === 'waitpoint') toolCalls += 1;
  }
  return { replies, toolCalls };
}

/** Row indexes carrying the「由编辑重新生成」footnote: the first assistant row after each edited
 *  user row (stops at the next user row). Shared by the desktop MessageStream + mobile MChatStream. */
export function regenNoteIndexes(rows: ChatRow[]): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind !== 'user' || !r.edited) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const k = rows[j].kind;
      if (k === 'user') break;
      if (k === 'assistant') { out.add(j); break; }
    }
  }
  return out;
}

/**
 * Whole-turn assistant text, keyed by the final substantive row in that turn.
 *
 * A turn ends at the next HUMAN message only. System-authored user rows (a background agent's
 * result, a task callback, a resume signal — see systemOriginLabel) are the machine steering itself
 * and read as one quiet hint line, so ending the turn there stranded the copy button mid-answer:
 * the reader saw prose, a copy icon, then the hint line and more tool calls under it. The reply
 * between two human messages is one thing to copy, and its button belongs at the bottom of it.
 *
 * The key is always a row that renders the action — assistant / tools / notice / interaction /
 * subagent, and the system-authored hint row, which renders it precisely so it can be a turn's last
 * row: a turn that trails off into「后台代理结果」hints would otherwise keep its button above them,
 * stranded mid-answer again until the next assistant row pushed it down. Divider rows and real user
 * bubbles carry no copy affordance, so landing the key on one would hide the button entirely.
 *
 * With `live` the last turn is still being written, so it offers nothing to copy yet: its button
 * would copy half an answer, and it would sit under the running work. A message the agent has not
 * read yet (`pending`) belongs to that running turn rather than opening a new one.
 */
export function assistantTurnCopyTargets(rows: ChatRow[], opts: { live?: boolean } = {}): Map<number, string> {
  return new Map([...assistantTurnTargets(rows, opts)].map(([index, turn]) => [index, turn.text]));
}

/** What a finished turn offers under its last row: the whole reply, and when its last text landed. */
export interface TurnTarget {
  text: string;
  ts?: string;
}

/** assistantTurnCopyTargets with each turn's reply time — the stamp the turn's action row shows. */
export function assistantTurnTargets(rows: ChatRow[], opts: { live?: boolean } = {}): Map<number, TurnTarget> {
  const targets = new Map<number, TurnTarget>();
  let texts: string[] = [];
  let ts: string | undefined;
  let tailIndex: number | null = null;
  const flush = (): void => {
    if (tailIndex != null) targets.set(tailIndex, { text: texts.join('\n\n'), ...(ts ? { ts } : {}) });
    texts = [];
    ts = undefined;
    tailIndex = null;
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === 'user') {
      if (opensTurn(row)) flush();
      // Part of the turn it lands in, and eligible to be its LAST row — the button belongs under
      // the whole reply, hint lines included.
      else if (!row.pending && texts.length > 0) tailIndex = i;
      continue;
    }
    if (row.kind === 'assistant' && row.text.length > 0) {
      texts.push(row.text);
      ts = row.ts ?? ts;
    }
    if (row.kind !== 'divider' && row.kind !== 'thinking' && texts.length > 0) tailIndex = i;
  }
  if (!opts.live) flush();
  return targets;
}

/** A human message opens a turn; so does a lead's message to its worker. A message the agent has
 *  not read yet belongs to the running turn instead. */
function opensTurn(row: Extract<ChatRow, { kind: 'user' }>): boolean {
  if (row.pending) return false;
  return !row.systemOrigin || systemOriginDisplay(row.systemOrigin) === 'bubble';
}

/** Rows that trail the stream without being what the agent is doing: messages it has not read
 *  yet, and kept rows that render nothing. */
function trailsWithoutActing(row: ChatRow): boolean {
  if (row.kind === 'user' || row.kind === 'team-updates') return !!row.pending;
  return row.kind === 'assistant' && !row.preview && !row.text.trim() && !row.attachments?.length && !row.decisions?.length;
}

/**
 * The tool run that is what the agent is doing right now — the last thing it put in a running
 * turn — or -1. Its line says what is happening ("Running pnpm test") rather than what was done.
 */
export function liveToolsIndex(rows: ChatRow[], live: boolean): number {
  if (!live) return -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (trailsWithoutActing(rows[i])) continue;
    return rows[i].kind === 'tools' ? i : -1;
  }
  return -1;
}
