import type { ToolUseSubagent } from '../normalize/event-types.js';
import type { SubagentActivityKind } from './event-translator.js';

/** Read the subagent linkage the CLI puts on every stdout line. Undefined = the main agent's
 *  own call. Nothing is added to any tool's parameter schema: this rides the transport
 *  envelope, so the model neither sees nor reports it. */
export function subagentAttribution(data: any): ToolUseSubagent | undefined {
  const parentToolUseId = data?.parent_tool_use_id;
  if (typeof parentToolUseId !== 'string' || !parentToolUseId) return undefined;
  return {
    parentToolUseId,
    type: typeof data?.subagent_type === 'string' ? data.subagent_type : null,
    description: typeof data?.task_description === 'string' ? data.task_description : null,
    model: typeof data?.message?.model === 'string' ? data.message.model : null,
  };
}

/** The two subagent line shapes §17 G4-SA6 admits. A replay echo is the CLI's delivery ack for an
 *  injected message, not subagent work, so it is not a census line. */
export function subagentActivityKind(data: any): SubagentActivityKind | null {
  if (data.type === 'assistant') return 'assistant';
  if (data.type === 'user' && !data.isReplay) return 'tool_result';
  return null;
}

/**
 * Extract the prompt text from a `--replay-user-messages` echo. `message.content` arrives either
 * as a bare string or as text blocks. Returns null for anything else — notably the tool_result
 * carriers print mode already emits as `user` lines, which must never be read as a prompt echo.
 */
export function extractReplayText(data: any): string | null {
  const content = data?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text as string);
  return parts.length ? parts.join('') : null;
}

/**
 * How many queued injections, from the head, a replay echo delivers; 0 when it is none of them.
 * The CLI drains everything queued when it next reads input and joins the prompts with "\n" into
 * one user message (CLI 2.1.280, 2026-11-07), so one echo can carry several injections.
 */
export function echoedInjectionCount(pending: readonly { prompt: string }[], text: string): number {
  let joined: string | null = null;
  for (let count = 1; count <= pending.length; count++) {
    const prompt = pending[count - 1].prompt;
    joined = joined === null ? prompt : `${joined}\n${prompt}`;
    if (joined === text) return count;
    if (joined.length >= text.length) return 0;
  }
  return 0;
}

/** A stdout line as JSON; undefined when it is not JSON. */
export function parseLine(line: string): any {
  try { return JSON.parse(line); } catch { return undefined; }
}
