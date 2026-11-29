import { readFileSync } from 'fs';
import { DEFAULT_PLAN_DIRS, PROJECT_SETTINGS } from './defaults.js';
import { summarizeToolInput } from './tool-summarizers.js';
import { buildPrompt as sharedBuildPrompt } from '../normalize/prompt-builder.js';
import type { NormalizedEvent } from '../normalize/event-types.js';

export type ModelFallbackEvent = Extract<NormalizedEvent, { type: 'model_fallback' }>;

/** Parse both Claude transcript camelCase and stdout snake_case fallback events. */
export function parseModelFallbackEvent(raw: any): ModelFallbackEvent | null {
  if (raw?.type !== 'system' || raw.subtype !== 'model_refusal_fallback') return null;
  const originalModel = raw.originalModel ?? raw.original_model;
  const fallbackModel = raw.fallbackModel ?? raw.fallback_model;
  if (typeof originalModel !== 'string' || originalModel.length === 0) return null;
  if (typeof fallbackModel !== 'string' || fallbackModel.length === 0) return null;
  return { type: 'model_fallback', originalModel, fallbackModel };
}

export type ApiRetryEvent = Extract<NormalizedEvent, { type: 'api_retry' }>;

/** Claude Code's `system`/`api_retry` stdout line: one per retried API call. */
export function parseApiRetryEvent(raw: any): ApiRetryEvent | null {
  if (raw?.type !== 'system' || raw.subtype !== 'api_retry') return null;
  if (typeof raw.attempt !== 'number') return null;
  return { type: 'api_retry', attempt: raw.attempt, error: typeof raw.error === 'string' ? raw.error : null };
}

// ── Token-level streaming (`--include-partial-messages`) ────────────────────────────────────────
//
// With that flag the CLI interleaves `stream_event` lines into stdout while a block is being
// generated. Observed sequence for a reply that thinks first (live capture, Claude Code 2.1.x):
//
//   message_start(msg_X) → content_block_start(0, thinking) → thinking deltas
//     → assistant(1 block: thinking) → content_block_stop(0)
//     → content_block_start(1, text) → text deltas
//     → assistant(1 block: text)     → content_block_stop(1)
//     → message_delta → message_stop → result
//
// Two consequences drive the design below:
//  1. Each content block gets its OWN complete `assistant` event carrying a single-element
//     `content` array. The block's position in that array is therefore always 0 and can NOT be
//     used to recover the streamed `content_block_index` (here the text block is index 1). The
//     open text block is what ties them together — see takeTextBlockId.
//  2. The `assistant` event arrives just BEFORE its block's content_block_stop, so the id must
//     survive the stop event.
//
// Thinking summaries have their own cursor and callback; they never consume a text block id.
// `input_json_delta` remains ignored: tools render from the complete tool_use block.

/** Per-session cursor over the `stream_event` sequence. Cheap and self-healing: every
 *  `message_start` resets it, so a missed line can at worst drop one block's deltas. */
export interface StreamDeltaState {
  /** `message.id` of the message being streamed — the first half of every blockId. */
  messageId: string | null;
  /** Backend-reported model for the current message. */
  model: string | null;
  /** blockId of the text block currently open, awaiting its complete `assistant` event. */
  textBlockId: string | null;
  /** Independent cursor for complete thinking summaries. */
  thinkingBlockId: string | null;
}

export function createStreamDeltaState(): StreamDeltaState {
  return { messageId: null, model: null, textBlockId: null, thinkingBlockId: null };
}

function observeMessageStart(event: any, state: StreamDeltaState): void {
  state.messageId = typeof event.message?.id === 'string' ? event.message.id : null;
  state.model = typeof event.message?.model === 'string' ? event.message.model : null;
  state.textBlockId = null;
  state.thinkingBlockId = null;
}

function observeBlockStart(event: any, state: StreamDeltaState): void {
  if (!state.messageId || typeof event.index !== 'number') return;
  const blockId = `${state.messageId}:${event.index}`;
  if (event.content_block?.type === 'text') state.textBlockId = blockId;
  if (event.content_block?.type === 'thinking') state.thinkingBlockId = blockId;
}

export type StreamDelta = { text: string; blockId: string; kind?: 'thinking' };

function parseBlockDelta(event: any, state: StreamDeltaState): StreamDelta | null {
  const kind = event.delta?.type;
  if (kind !== 'text_delta' && kind !== 'thinking_delta') return null;
  const text = kind === 'thinking_delta' ? event.delta.thinking : event.delta.text;
  if (typeof text !== 'string' || text.length === 0) return null;
  if (!state.messageId || typeof event.index !== 'number') return null;
  const blockId = `${state.messageId}:${event.index}`;
  if (kind === 'thinking_delta') {
    state.thinkingBlockId = blockId;
    return { kind: 'thinking', text, blockId };
  }
  state.textBlockId = blockId;
  return { text, blockId };
}

/** Translate a partial stdout event while advancing only its own block cursor. */
export function parseStreamEvent(
  data: any,
  state: StreamDeltaState,
): StreamDelta | null {
  if (!data || data.type !== 'stream_event' || data.parent_tool_use_id) return null;
  const event = data.event;
  if (!event || typeof event.type !== 'string') return null;
  if (event.type === 'message_start') {
    observeMessageStart(event, state);
    return null;
  }
  if (event.type === 'content_block_start') {
    observeBlockStart(event, state);
    return null;
  }
  return event.type === 'content_block_delta' ? parseBlockDelta(event, state) : null;
}

/**
 * Consume the blockId of the streamed text block that the complete `assistant` event now being
 * handled belongs to. Returns null when nothing streamed (kill switch, older CLI, thinking-only
 * message) — the finalizing path then behaves exactly as before, without a blockId.
 *
 * Consumed once: a block's id is handed out to exactly one complete message, so a later event
 * can never re-adopt a stale id.
 */
export function takeTextBlockId(state: StreamDeltaState): string | null {
  const id = state.textBlockId;
  state.textBlockId = null;
  return id;
}

export function takeThinkingBlockId(state: StreamDeltaState): string | null {
  const id = state.thinkingBlockId;
  state.thinkingBlockId = null;
  return id;
}

export function formatAssistantEvent(data: any): string | null {
  const parts: string[] = [];
  for (const block of (data.message?.content || [])) {
    if (block.type === 'text') {
      parts.push(`[assistant] ${block.text || ''}`);
    } else if (block.type === 'tool_use') {
      parts.push(`[tool_use] ${block.name || '?'}: ${summarizeToolInput(block.name, block.input || {})}`);
    }
  }
  return parts.length ? parts.join('\n') : null;
}

export function formatUserEvent(data: any): string | null {
  const content = data.message?.content;
  // `user` lines come in two shapes: the tool_result carriers this formatter exists for (block
  // array), and — since `--replay-user-messages` — the prompt echo, whose content is a bare
  // string. Without this guard the loop below would iterate that string character by character
  // (a 40 KB prompt = 40 000 no-op iterations per echo).
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type !== 'tool_result') continue;
    let inner = block.content || '';
    let preview;
    if (Array.isArray(inner)) preview = inner.filter((b: any) => b.type === 'text').map((b: any) => b.text || '').join(' ');
    else if (typeof inner === 'string') preview = inner;
    else preview = JSON.stringify(inner);
    parts.push(`[tool_result]${block.is_error ? ' [ERROR]' : ''}: ${preview}`);
  }
  return parts.length ? parts.join('\n') : null;
}

export function formatResultEvent(data: any): string {
  const resultText = data.result || '';
  const costStr = data.total_cost_usd != null ? `$${data.total_cost_usd.toFixed(4)}` : '?';
  const durStr = data.duration_ms != null ? `${(data.duration_ms / 1000).toFixed(1)}s` : '?';
  return `[result] turns=${data.num_turns}, cost=${costStr}, duration=${durStr}\n  → ${resultText}`;
}

const EVENT_FORMATTERS: Record<string, (data: any) => string | null> = {
  assistant: formatAssistantEvent,
  user:      formatUserEvent,
  result:    formatResultEvent,
};

export function formatEvent(data: any): string | null {
  const type = data.type || '';
  if (type === 'system' && data.subtype === 'init') {
    return `[init] model=${data.model || '?'}, session=${(data.session_id || '').substring(0, 8)}`;
  }
  if (type === 'system' || type === 'rate_limit_event') return null;
  const fn = EVENT_FORMATTERS[type];
  return fn ? fn(data) : null;
}

// D6: attachments reach the prompt in the one shape `UserMessage` declares. This used to map
// `{mimetype, localPath, name}` back to `{mimeType, path}` — the inverse of a map the caller had
// just applied, with `name` computed and then thrown away because the builder derives it itself.
export { sharedBuildPrompt as buildPrompt };

/** Merge a brief epilogue with a substantially longer earlier message (e.g. an orient briefing) so Slack gets the real content.
 *  Triggers only when final is both absolutely short (<300) AND relatively short (<50% of longest). */
export function mergeSubstantialOutput(finalOutput: string | null, longestOutput: string | null): string | null {
  if (!finalOutput || !longestOutput) return finalOutput;
  if (finalOutput === longestOutput) return finalOutput;
  if (finalOutput.length < 300 && finalOutput.length < longestOutput.length * 0.5) {
    return longestOutput + '\n\n---\n' + finalOutput;
  }
  return finalOutput;
}

export type ExtractResultOutcome =
  | { resolved: true; value: any; error?: undefined }
  | { resolved: false; error: Error; value?: undefined };

function rateLimitResultMessage(resultData: any): string | null {
  if (!resultData?.is_error || typeof resultData.result !== 'string') return null;
  const message = resultData.result;
  const normalized = message.toLowerCase();
  return /hit your (?:[\w-]+ )?limit/.test(normalized)
    || normalized.includes('rate limit')
    || normalized.includes('rate_limit')
    || normalized.includes('too many requests')
    || normalized.includes('temporarily limiting requests')
    ? message
    : null;
}

export function extractResult(
  resultData: any,
  effectiveSessionId: string,
  code: number,
  stderr: string,
  planFilePath: string | null,
  enteredPlanMode: boolean,
  exitedPlanMode: boolean,
  finalOutput: string | null,
  longestOutput: string | null,
): ExtractResultOutcome {
  let total_cost_usd: number | null = null, num_turns: number | null = null, rateLimited = false, rateLimitMessage: string | null = null;
  // When Claude creates a new session (e.g. because --resume failed), capture the actual
  // session_id so we don't keep reusing a stale one.
  let resolvedSessionId = effectiveSessionId;
  if (resultData) {
    if (resultData.total_cost_usd != null) total_cost_usd = resultData.total_cost_usd;
    if (resultData.num_turns != null) num_turns = resultData.num_turns;
    const detectedRateLimit = rateLimitResultMessage(resultData);
    if (detectedRateLimit) {
      rateLimited = true;
      rateLimitMessage = detectedRateLimit;
    }
    // Capture the actual session_id Claude used (may differ from requested on --resume failure)
    if (typeof resultData.session_id === 'string' && resultData.session_id !== effectiveSessionId) {
      resolvedSessionId = resultData.session_id;
    }
    // Non-rate-limit errors from Claude (e.g. "No conversation found with session ID"),
    // reported inline via is_error on the result event. Previously these were silently
    // treated as success because the process exit code was 0.
    if (resultData.is_error && !rateLimited) {
      const errorMsg = Array.isArray(resultData.errors) && resultData.errors.length > 0
        ? resultData.errors.join('; ')
        : (typeof resultData.result === 'string' && resultData.result ? resultData.result : 'Claude reported an error during execution');
      return { resolved: false, error: new Error(errorMsg) };
    }
  }
  const effectiveOutput = mergeSubstantialOutput(finalOutput, longestOutput);
  const value = { sessionId: resolvedSessionId, total_cost_usd, num_turns, rateLimited, rateLimitMessage, planFilePath, enteredPlanMode, exitedPlanMode, askUserQuestions: [], finalOutput: effectiveOutput || null,
    ...(resultData?.terminal_reason === 'hook_stopped' ? { hookStopped: true } : {}) };
  if (rateLimited) return { resolved: true, value };
  if (code !== 0) return { resolved: false, error: new Error(stderr || `claude exited with code ${code}`) };
  return { resolved: true, value };
}

// --- Plan file detection ---

function normalizePlanDir(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function resolvePlanDirectories(): string[] {
  const dirs: string[] = [];
  try {
    const settings = JSON.parse(readFileSync(PROJECT_SETTINGS, 'utf8'));
    const configured = normalizePlanDir(settings?.plansDirectory);
    if (configured) dirs.push(configured);
  } catch {}
  for (const dir of DEFAULT_PLAN_DIRS) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

export const PLAN_DIRS = resolvePlanDirectories();

export function isPlanFilePath(filePath: unknown): boolean {
  if (typeof filePath !== 'string' || !filePath) return false;
  const normalized = filePath.replace(/\\/g, '/');
  return PLAN_DIRS.some(dir => normalized.includes(`${dir}/`) || normalized.endsWith(`/${dir}`));
}

// sessionId → most recent plan file written in the active turn. Module-scoped per
// DR-0008 task e0b6 Design Decision 3: external callers mutate via setActivePlanFile /
// clearActivePlanFile and read via getCurrentPlanFilePath; the Map is never exported.
const activePlanFiles = new Map<string, string>();

export function setActivePlanFile(sessionId: string, path: string): void {
  if (!sessionId || !path) return;
  activePlanFiles.set(sessionId, path);
}

export function clearActivePlanFile(sessionId: string): void {
  if (!sessionId) return;
  activePlanFiles.delete(sessionId);
}

export function getCurrentPlanFilePath(sessionId: string): string | null {
  if (!sessionId) return null;
  return activePlanFiles.get(sessionId) || null;
}
