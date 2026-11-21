import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { AgentRole } from '@core/agents/roles.js';
import { roleToolsForBackend } from '@core/agents/roles.js';
import { addTurnUsage, emptyUsage, finiteNumber } from '@core/agents/subagent/usage.js';
import type { ModelSpec } from '@core/agents/subagent/model-spec.js';
import type {
  ChildAccumulator, ChildEventForwarder, SubagentResult, SubagentTask,
} from '@core/agents/subagent/types.js';
import { createChildSession, type ChildSessionFactory, type ChildSessionHandle } from './child-session.js';
import { messageEndMessage, textFromMessage } from './child-events.js';
import { withoutUnseenImages } from './event-parser.js';
import { PI_INTERACTION_BRIDGE_ENV, PI_TEAM_LEAD_ENV, PI_TEAM_WORKER_ENV } from './session-options.js';
import { CLEAN_RUN_ENV, workspacePrompt } from '@core/workspace.js';
import { childPrompt } from '@core/agents/subagent/workspace.js';

export interface PiChildRequest {
  task: SubagentTask;
  role: AgentRole;
  cwd: string;
  /** A clean child's workspace: it becomes the cwd, context files stay unloaded and the workspace
   *  section follows the role prompt. Null or absent for an ordinary child. */
  workspace?: string | null;
  /** PI agent dir whose auth.json and models.json the child authenticates and routes with. */
  agentDir: string;
  /** The parent session's env; the child's is derived from it. */
  parentEnv: NodeJS.ProcessEnv;
  /** The child's model, already chosen by whoever launches it (`selectChildModel`); absent or empty
   *  leaves the choice to PI's own default. Taken as is — nothing here picks again. */
  model?: ModelSpec | null;
  /** Nested session factory; tests substitute a fake. */
  createSession?: ChildSessionFactory;
  /** The Cortex extensions the child loads, closed over the child's own env and the provider the
   *  child declared — null whenever the selection names a model without one, which is the only
   *  honest answer before PI's resolver has run. */
  childExtensions: (env: NodeJS.ProcessEnv, childProvider: string | null) => InlineExtension[];
  signal?: AbortSignal;
  forward?: ChildEventForwarder;
}

/** The child's env: the parent's, marked as a subagent and stripped of the interaction bridge, so the child's tool shims skip the Agent tool and its MCP bridge loads only
 *  the core bundle. */
export function buildChildEnv(parentEnv: NodeJS.ProcessEnv, agentDir: string, clean = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parentEnv, PI_CODING_AGENT_DIR: agentDir, CORTEX_PI_SUBAGENT: '1' };
  delete env[PI_INTERACTION_BRIDGE_ENV];
  delete env[PI_TEAM_LEAD_ENV];
  delete env[PI_TEAM_WORKER_ENV];
  // A clean child of an ordinary parent is clean in its tools too.
  if (clean) env[CLEAN_RUN_ENV] = '1';
  return env;
}

/** Run one task on its own nested PI session; the session is disposed however the run ends. */
export async function runPiChild(request: PiChildRequest): Promise<SubagentResult> {
  const { task, role } = request;
  const selection = request.model ?? {};
  const create = request.createSession ?? createChildSession;
  const workspace = request.workspace ?? null;
  const handle = await create({
    cwd: workspace ?? request.cwd,
    agentDir: request.agentDir,
    provider: selection.provider ?? null,
    model: selection.model ?? null,
    thinking: selection.thinking ?? null,
    tools: roleToolsForBackend(role, 'pi'),
    appendSystemPrompt: [
      ...(role.systemPrompt ? [role.systemPrompt] : []),
      ...(workspace ? [workspacePrompt(workspace)] : []),
    ],
    ...(workspace ? { noContextFiles: true } : {}),
    extensions: request.childExtensions(
      buildChildEnv(request.parentEnv, request.agentDir, workspace !== null),
      selection.provider ?? null,
    ),
  });
  try {
    const result = await collectChild(handle, task, request.signal, request.forward);
    if (!result.model) result.model = selection.model;
    return result;
  } finally {
    handle.dispose();
  }
}

/**
 * Drive the child through one prompt. PI's `prompt()` resolves once the run is over, so the
 * accumulator is complete when it returns; an abort in the meantime stops the run and rejects,
 * whatever PI's own stop reason ended up being.
 */
async function collectChild(
  handle: ChildSessionHandle,
  task: SubagentTask,
  signal: AbortSignal | undefined,
  forward?: ChildEventForwarder,
): Promise<SubagentResult> {
  if (signal?.aborted) throw new Error('Subagent was aborted.');
  const accumulator: ChildAccumulator = { output: '', usage: emptyUsage() };
  const unsubscribe = handle.session.subscribe((event) => {
    const raw = event as unknown as Record<string, unknown>;
    processEvent(accumulator, withoutUnseenImages(raw, handle.session.model), forward);
  });
  const onAbort = (): void => { void handle.session.abort().catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await handle.session.prompt(childPrompt(task));
  } finally {
    signal?.removeEventListener('abort', onAbort);
    unsubscribe();
  }
  if (signal?.aborted) throw new Error('Subagent was aborted.');
  return childResult(task, accumulator);
}

export function childResult(task: SubagentTask, accumulator: ChildAccumulator): SubagentResult {
  return {
    description: task.description,
    prompt: task.prompt,
    subagentType: task.subagent_type,
    output: accumulator.output,
    usage: accumulator.usage,
    model: accumulator.model,
    provider: accumulator.provider,
    backend: 'pi',
    stopReason: accumulator.stopReason,
    errorMessage: accumulator.errorMessage,
  };
}

function processEvent(
  accumulator: ChildAccumulator,
  event: Record<string, unknown>,
  forward?: ChildEventForwarder,
): void {
  // Forward FIRST and unconditionally: the accumulator only cares about `message_end`, but the
  // transcript wants the child's tool calls too. The model is read off the accumulator so a notice
  // can name it as soon as the child's first message reports one.
  if (forward) {
    try { forward(event, accumulator); }
    catch { /* the channel is best-effort: a broken notice must not fail the subagent */ }
  }
  const message = messageEndMessage(event);
  if (!message) return;
  recordUsage(accumulator, message);
  recordAssistantMessage(accumulator, message);
}

function recordUsage(accumulator: ChildAccumulator, message: Record<string, unknown>): void {
  if (message.role !== 'assistant') return;
  const usage = message.usage as Record<string, unknown> | undefined;
  const cost = usage?.cost as Record<string, unknown> | undefined;
  addTurnUsage(accumulator.usage, {
    input: finiteNumber(usage?.input),
    output: finiteNumber(usage?.output),
    cacheRead: finiteNumber(usage?.cacheRead),
    cacheWrite: finiteNumber(usage?.cacheWrite),
    cost: finiteNumber(cost?.total),
    contextTokens: finiteNumber(usage?.totalTokens),
    turns: 1,
  });
}

function stringOrPrevious(value: unknown, previous: string | undefined): string | undefined {
  return typeof value === 'string' ? value : previous;
}

function recordTerminalState(accumulator: ChildAccumulator, message: Record<string, unknown>): void {
  const stopReason = typeof message.stopReason === 'string' ? message.stopReason : undefined;
  if (!stopReason) {
    accumulator.errorMessage = stringOrPrevious(message.errorMessage, accumulator.errorMessage);
    return;
  }
  accumulator.stopReason = stopReason;
  accumulator.errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage : undefined;
}

function recordAssistantMessage(
  accumulator: ChildAccumulator,
  message: Record<string, unknown>,
): void {
  if (message.role !== 'assistant') return;
  accumulator.output = textFromMessage(message) || accumulator.output;
  accumulator.model = stringOrPrevious(message.model, accumulator.model);
  // Read off the child's own messages, never inherited from the parent: a child may run on another
  // provider entirely, and a guessed name would file its spend under a provider it never used.
  accumulator.provider = stringOrPrevious(message.provider, accumulator.provider);
  recordTerminalState(accumulator, message);
}
