import { Type } from '@sinclair/typebox';
import type { ExtensionContext, InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { findRole, loadRoles, type AgentRole } from '@core/agents/roles.js';
import {
  MAX_SUBAGENT_TASKS, SUBAGENT_CHAIN_DESCRIPTION, SUBAGENT_CLEAN_DESCRIPTION, SUBAGENT_DESCRIPTION,
  SUBAGENT_FILES_DESCRIPTION, SUBAGENT_PARALLEL_DESCRIPTION, SUBAGENT_ALLOW_DESCRIPTION,
  resolveInvocation,
} from '@core/agents/subagent/schema.js';
import {
  describeSubagent, type SubagentCatalog, type SubagentFieldDescriptions,
} from '@core/agents/subagent/catalog.js';
import { endStatusOf, failedChildResult, runInvocation } from '@core/agents/subagent/orchestrate.js';
import type {
  Invocation, RunChildFn, SubagentDetails, SubagentEndStatus, SubagentResult,
  SubagentTask, SubagentUsage,
} from '@core/agents/subagent/types.js';
import type { Backend } from '../types.js';
import type { ChildSessionFactory } from './child-session.js';
import type {
  StartBackgroundSubagent, StopBackgroundSubagent,
} from './background-subagent.js';
import { subagentChannel } from './child-events.js';
import { subagentEndNotice } from '@core/agents/subagent/attribution.js';
import { runPiChild } from './child-runner.js';
import { selectChildModel, type ModelSpec } from '@core/agents/subagent/model-spec.js';
import { checkTaskModels, type CheckDelegatedModel } from '@core/agents/subagent/delegation-policy.js';
import type { SubagentNotice } from '@core/agents/subagent/types.js';
import { openChildWorkspace, prepareCleanTasks, withWorkspaceNote } from '@core/agents/subagent/workspace.js';
import { PI_CLEAN_WORKSPACE_ENV } from './session-options.js';
import type { AllowedPath } from '@core/allowed-paths.js';

/** One path granted to a child; validated again by `resolveInvocation`. */
const AllowEntrySchema = Type.Object({
  path: Type.String(),
  device: Type.Optional(Type.String()),
  write: Type.Optional(Type.Boolean()),
});

/** Optional per-task fields shared by single mode and each parallel / chain task. */
function taskOptionFields(described: SubagentFieldDescriptions) {
  return {
    model: Type.Optional(Type.String({ description: described.model })),
    backend: Type.Optional(Type.Union([Type.Literal('claude'), Type.Literal('pi')], {
      description: described.backend,
    })),
    clean: Type.Optional(Type.Boolean({ description: SUBAGENT_CLEAN_DESCRIPTION })),
    files: Type.Optional(Type.Array(Type.String(), { description: SUBAGENT_FILES_DESCRIPTION })),
    allow: Type.Optional(Type.Array(AllowEntrySchema, { description: SUBAGENT_ALLOW_DESCRIPTION })),
  };
}

/** A parallel / chain task: the single-mode fields, described once at the top level. */
const TaskSchema = Type.Object({
  description: Type.String(),
  prompt: Type.String(),
  subagent_type: Type.String(),
  model: Type.Optional(Type.String()),
  backend: Type.Optional(Type.Union([Type.Literal('claude'), Type.Literal('pi')])),
  clean: Type.Optional(Type.Boolean()),
  files: Type.Optional(Type.Array(Type.String())),
  allow: Type.Optional(Type.Array(AllowEntrySchema)),
});

/** The field descriptions track the live catalog, so the schema is built per tool instead of being
 *  frozen at import time. */
function buildSubagentParameters(described: SubagentFieldDescriptions) {
  return Type.Object({
    description: Type.Optional(Type.String({ description: 'Short description for single mode.' })),
    prompt: Type.Optional(Type.String({ description: 'Complete prompt for single mode.' })),
    subagent_type: Type.Optional(Type.String({ description: described.subagentType })),
    ...taskOptionFields(described),
    parallel: Type.Optional(Type.Array(TaskSchema, {
      minItems: 1,
      maxItems: MAX_SUBAGENT_TASKS,
      description: SUBAGENT_PARALLEL_DESCRIPTION,
    })),
    chain: Type.Optional(Type.Array(TaskSchema, {
      minItems: 1,
      maxItems: MAX_SUBAGENT_TASKS,
      description: SUBAGENT_CHAIN_DESCRIPTION,
    })),
    run_in_background: Type.Optional(Type.Boolean({
      description: 'Return agent_id immediately; results arrive later. Default: wait for completion.',
    })),
  });
}

type SubagentParametersSchema = ReturnType<typeof buildSubagentParameters>;

const StopParameters = Type.Object({
  agent_id: Type.String({ description: 'The agent_id returned when the subagent was started.' }),
});

/** What the delegating PI session can tell the runner about itself. A child on the same backend
 *  inherits this routing; a child on the other backend resolves its own. */
export interface ForeignSubagentParent {
  backend: Backend;
  model?: string | null;
  provider?: string | null;
  /** The parent session's env, from which a nested `pi` child derives its own. */
  env: NodeJS.ProcessEnv;
}

/** One child this session cannot run itself, handed to the daemon-side runner. */
export interface ForeignSubagentRequest {
  task: SubagentTask;
  role: AgentRole;
  backend: Backend;
  cwd: string;
  /** A clean child's workspace (then also its `cwd`); null or absent for an ordinary child. */
  workspace?: string | null;
  /** Attribution block key, `${parentToolCallId}#${childIndex}`. */
  ref: string;
  parent: ForeignSubagentParent;
  signal?: AbortSignal;
  onNotice?: (notice: SubagentNotice) => void;
}

export type RunForeignSubagent = (request: ForeignSubagentRequest) => Promise<SubagentResult>;

/** One nested PI child's spend, handed to the host when that child ends. The ledger's unit is the
 *  child, not the message: a run of eight children files eight records, each naming who answered. */
export interface SubagentUsageReport {
  provider: string;
  model: string;
  usage: SubagentUsage;
  /** The task's description, for a host that files the child as a record of its own. */
  description?: string;
  /** The account the child answered on; absent, the provider's default login. */
  connection?: string;
}

export interface SubagentToolDeps {
  /** PI agent dir whose auth/models the `pi` children use. */
  agentDir: string;
  /** Set when `agentDir` is an account's: the adapter's own dir, where a child on another provider
   *  runs, since the account signs in to its own provider only. */
  homeAgentDir?: string;
  /** The account `agentDir` belongs to, filed on the spend of a child that answered on it. */
  account?: string;
  /** Where the shared role files live; defaults to the registry's own location. */
  rolesDir?: string;
  ensureRoles(): void;
  /** Creates one nested in-process PI session per `pi` child. */
  createSession: ChildSessionFactory;
  /** The Cortex extensions a child session runs with, closed over the child's env and the provider
   *  the child declared (null when only PI's resolver will know it). */
  childExtensions: (env: NodeJS.ProcessEnv, childProvider: string | null) => InlineExtension[];
  /** The parent session's env; each child's env is derived from it. */
  parentEnv: NodeJS.ProcessEnv;
  /** Receives every forwarded child event for the parent's transcript. Absent: no attribution. */
  onEvent?: (notice: SubagentNotice) => void;
  /** Receives each finished nested PI child's spend so it reaches the cost ledger. Absent: the
   *  child's tokens stay in the tool result and are never accounted. Children on another backend
   *  are not reported here: the daemon runner records those as runs of their own. */
  onUsage?: (report: SubagentUsageReport) => void;
  /** Runs children whose backend is not `pi`. Absent: such a task is an error, not a silent
   *  downgrade — a role asking for `claude` must not quietly answer from a PI model. */
  runForeignSubagent?: RunForeignSubagent;
  /** Registers a backgrounded run with the daemon. Absent: `run_in_background` is refused rather
   *  than silently downgraded to a blocking run, which would strand the caller for minutes. */
  startBackgroundSubagent?: StartBackgroundSubagent;
  /** Stops a backgrounded run by id. Absent: `agent_stop` is not registered at all. */
  stopBackgroundSubagent?: StopBackgroundSubagent;
  /** Refuses a model the delegation policy does not admit. Absent: any model may be named. */
  checkModel?: CheckDelegatedModel;
  /** A session's current authorized paths, which the children of a clean session inherit. Absent:
   *  children get only what their own `allow` grants. */
  sessionAllowedPaths?: (sessionId: string) => Promise<AllowedPath[]>;
}

/** A clean parent's authorized paths, read when the call is made: the list may change between
 *  turns without restarting the session. Best-effort — a failed read grants nothing extra. */
async function inheritedAllowedPaths(deps: SubagentToolDeps, parentWorkspace: string | null): Promise<AllowedPath[]> {
  const sessionId = deps.parentEnv.CORTEX_SESSION_ID;
  if (!parentWorkspace || !sessionId || !deps.sessionAllowedPaths) return [];
  return deps.sessionAllowedPaths(sessionId).catch(() => []);
}

/**
 * Hand a nested PI child's spend to the host, once, as the child ends.
 *
 * Reported only when the child's own messages named the provider that answered: without one the
 * ledger has nowhere honest to file the record, and a child that never reached a provider spent
 * nothing to file. An aborted child files nothing — its accumulator dies with the cancelled run.
 * Best-effort by contract: accounting must never fail a subagent that already did its work.
 */
function reportChildUsage(deps: SubagentToolDeps, result: SubagentResult, sessionProvider: string | null): void {
  if (!deps.onUsage || !result.provider || result.usage.turns === 0) return;
  const onAccount = deps.account && deps.homeAgentDir && result.provider === sessionProvider;
  try {
    deps.onUsage({
      provider: result.provider, model: result.model ?? '', usage: result.usage, description: result.description,
      ...(onAccount ? { connection: deps.account } : {}),
    });
  } catch { /* best-effort */ }
}

/** A child stays on the session's account only while it runs the account's provider. */
function childAgentDir(deps: SubagentToolDeps, ctx: ChildContext, model: ModelSpec): string {
  const sessionProvider = ctx.model?.provider ?? null;
  const provider = model.provider ?? sessionProvider;
  return deps.homeAgentDir && provider !== sessionProvider ? deps.homeAgentDir : deps.agentDir;
}

function fallbackModel(ctx: ExtensionContext) {
  return ctx.model ? { id: ctx.model.id, provider: ctx.model.provider } : null;
}

/** Task → role → this session's own backend. A `pi` session is the parent here by construction. */
function resolveBackend(task: SubagentTask, role: AgentRole): Backend {
  return task.backend ?? role.backend ?? 'pi';
}

/** Values needed by later chain links must survive SDK context disposal and model switches. */
interface ChildContext {
  cwd: string;
  model: ReturnType<typeof fallbackModel>;
  /** This session's workspace when it is clean; its children work there too. */
  parentWorkspace: string | null;
}

/** Where one child runs: its clean workspace, or the parent's cwd. */
interface ChildPlace {
  cwd: string;
  workspace: string | null;
}

function buildRunChild(
  ctx: ChildContext,
  deps: SubagentToolDeps,
  roles: AgentRole[],
  parentToolCallId: string,
): RunChildFn {
  return (task, index, signal, forward) => {
    const role = findRole(roles, task.subagent_type);
    const backend = resolveBackend(task, role);
    const ref = `${parentToolCallId}#${index}`;
    const execute = async (): Promise<SubagentResult> => {
      // Only a clean child waits on its folder: an ordinary one starts in this same tick.
      const workspace = task.clean
        ? await openChildWorkspace(task, { parentWorkspace: ctx.parentWorkspace, runId: parentToolCallId, index })
        : null;
      const place = { cwd: workspace ?? ctx.cwd, workspace };
      const model = selectChildModel(task, role, ctx.model && { model: ctx.model.id, provider: ctx.model.provider });
      const result = backend === 'pi'
        ? await runPiChild({
          task, role, ...place, agentDir: childAgentDir(deps, ctx, model), parentEnv: deps.parentEnv,
          model,
          createSession: deps.createSession,
          childExtensions: deps.childExtensions, signal, forward,
        })
        : await runForeignChild(ctx, deps, { task, role, backend, ref, ...place }, signal);
      return withWorkspaceNote(result, workspace);
    };
    return runAndSeal(deps, { task, backend, ref, sessionProvider: ctx.model?.provider ?? null }, signal, execute);
  };
}

/** One child as its seal and its spend name it. */
interface ChildRun {
  task: SubagentTask;
  backend: Backend;
  ref: string;
  /** The parent session's provider: a child answering on it used the session's account. */
  sessionProvider: string | null;
}

async function runAndSeal(
  deps: SubagentToolDeps, { task, backend, ref, sessionProvider }: ChildRun,
  signal: AbortSignal | undefined, execute: () => Promise<SubagentResult>,
): Promise<SubagentResult> {
  const seal = (status: SubagentEndStatus): void => {
    try { deps.onEvent?.(subagentEndNotice(ref, task, backend, status)); }
    catch { /* attribution is best-effort */ }
  };
  try {
    const result = await execute();
    if (backend === 'pi') reportChildUsage(deps, result, sessionProvider);
    seal(signal?.aborted ? 'killed' : endStatusOf(result));
    return result;
  } catch (error) {
    seal(signal?.aborted ? 'killed' : 'failed');
    if (signal?.aborted) throw error;
    return failedChildResult(task, error);
  }
}

/** A child on the other backend: same contract, run by the daemon rather than in this process. */
function runForeignChild(
  ctx: ChildContext,
  deps: SubagentToolDeps,
  child: { task: SubagentTask; role: AgentRole; backend: Backend; ref: string } & ChildPlace,
  signal: AbortSignal | undefined,
): Promise<SubagentResult> {
  if (!deps.runForeignSubagent) {
    throw new Error(`Delegating to the ${child.backend} backend is unavailable in this session.`);
  }
  const parent = ctx.model;
  return deps.runForeignSubagent({
    ...child,
    parent: {
      backend: 'pi', model: parent?.id ?? null, provider: parent?.provider ?? null,
      env: deps.parentEnv,
    },
    signal, onNotice: deps.onEvent,
  });
}

function textResult(text: string): { content: Array<{ type: 'text'; text: string }>; details: undefined } {
  return { content: [{ type: 'text', text }], details: undefined };
}

/**
 * Hand the run to the daemon and answer with its id.
 *
 * The tool call returns now, so nothing from this point on may depend on the call's own `signal`
 * (already aborting) or on `ctx` surviving — the child runner closes over the values it needs. The
 * host binds a session-owned writer before constructing any runner/channel. Nothing is teed to
 * the parent's runtime: all three notice producers use this invocation-local dependency copy, and
 * so does the children's spend — a child that ends after the parent's turn has no turn left to be
 * billed to, so the host files it on its own.
 */
async function startInBackground(
  deps: SubagentToolDeps,
  invocation: Invocation,
  bindRunChild: (deps: SubagentToolDeps) => RunChildFn,
  toolCallId: string,
) {
  if (!deps.startBackgroundSubagent) {
    throw new Error('run_in_background is unavailable in this session.');
  }
  const { id } = await deps.startBackgroundSubagent({
    invocation,
    toolCallId,
    bindNoticeSink: (onEvent, onUsage) => ({
      runChild: bindRunChild({ ...deps, onEvent, onUsage }),
      channel: subagentChannel(toolCallId, onEvent, invocation.mode === 'chain'),
    }),
    sessionId: deps.parentEnv.CORTEX_SESSION_ID || null,
    conduit: deps.parentEnv.SLACK_CHANNEL || deps.parentEnv.FEISHU_CHANNEL || undefined,
    project: deps.parentEnv.CORTEX_PROJECT || undefined,
  });
  return textResult(
    `Agent ${id} started in the background. Its result will be delivered to you when it is ready. `
    + `Stop it early with agent_stop("${id}").`,
  );
}

function subagentExecutor(deps: SubagentToolDeps): ToolDefinition<SubagentParametersSchema, SubagentDetails>['execute'] {
  return async (toolCallId, params, signal, _update, ctx) => {
    deps.ensureRoles();
    const parentWorkspace = deps.parentEnv[PI_CLEAN_WORKSPACE_ENV] || null;
    // Fail before any child starts if a role or a given file is missing: a half-run fan-out is
    // worse than none.
    const parentAllowed = await inheritedAllowedPaths(deps, parentWorkspace);
    const invocation = prepareCleanTasks(resolveInvocation(params), { cwd: ctx.cwd, parentWorkspace, parentAllowed });
    const roles = loadRoles(deps.rolesDir);
    for (const task of invocation.tasks) findRole(roles, task.subagent_type);
    const context = { cwd: ctx.cwd, model: fallbackModel(ctx), parentWorkspace };
    checkTaskModels(deps.checkModel, invocation.tasks, task => resolveBackend(task, findRole(roles, task.subagent_type)),
      context.model && { backend: 'pi', provider: context.model.provider, model: context.model.id });
    const bindRunChild = (bound: SubagentToolDeps): RunChildFn => buildRunChild(context, bound, roles, toolCallId);
    if (params.run_in_background) {
      return startInBackground(deps, invocation, bindRunChild, toolCallId);
    }
    return runInvocation(
      invocation, bindRunChild(deps), signal,
      subagentChannel(toolCallId, deps.onEvent, invocation.mode === 'chain'),
    );
  };
}

export function createSubagentTool(
  deps: SubagentToolDeps,
  catalog: SubagentCatalog = {},
): ToolDefinition<SubagentParametersSchema, SubagentDetails> {
  const described = describeSubagent(catalog);
  return {
    name: 'agent',
    label: 'Agent',
    description: SUBAGENT_DESCRIPTION + described.catalog,
    parameters: buildSubagentParameters(described),
    execute: subagentExecutor(deps),
  };
}

/** The sibling of `run_in_background`: registered only when the session can background a run at
 *  all, since an id it could never have been given is nothing to stop. */
export function createSubagentStopTool(
  deps: SubagentToolDeps,
): ToolDefinition<typeof StopParameters, SubagentDetails> | null {
  const stop = deps.stopBackgroundSubagent;
  if (!stop) return null;
  return {
    name: 'agent_stop',
    label: 'AgentStop',
    description:
      'Stop a subagent and discard its output; not for collecting results.',
    parameters: StopParameters,
    async execute(_toolCallId, params) {
      const status = await stop(params.agent_id);
      if (!status) return textResult(`No such agent run: ${params.agent_id}.`);
      return textResult(`Agent ${params.agent_id} is now ${status}.`);
    },
  };
}
