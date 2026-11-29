import { randomUUID } from 'node:crypto';
import { createLogger } from '@core/log.js';
import type { Backend } from '@core/types/agent-types.js';
import type { Session } from '@store/session-registry-repo.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { conversationLedger } from '@store/conversation-ledger-repo.js';
import { boardRepo } from '@store/board-repo.js';
import { createDirectSession } from '@domain/sessions/session-lifecycle.js';
import { setSessionAsync } from '@domain/sessions/session.js';
import { isTeamLead, isTeamWorker, MAX_RUNNING_WORKERS, WORKER_NAME_RE } from '@domain/sessions/team.js';
import { sessionState } from '@core/session-state.js';
import {
  applyChannelSelection, readChannelSelection, resolveBackendForChannel, resolveDaemonSelection,
} from '@domain/agents/index.js';
import { resolveModelRef } from '@domain/agents/models.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { parseModelSpec, type ModelSpec } from '@core/agents/subagent/model-spec.js';
import { delegationName, type CheckDelegatedModel } from '@core/agents/subagent/delegation-policy.js';
import { checkDelegatedModel } from '@domain/agents/delegation.js';
import { isRebuildHeld } from '@domain/system/rebuild-hold.js';
import { deliverToSession, type DeliverToSessionOptions } from './session-gateway.js';
import { orchestrationBus } from './runtime.js';
import { cancelChannelRuns } from './routing/commands/cancel.js';
import { deliverWorkerReport, type WorkerReportOutcome } from './team-delivery.js';
import {
  briefOf, clearDispatch, describeTeam, formatAge, inactiveLine, isWorkerBusy, noteDispatch, noteTurnReported,
  rosterLine, statusLabel, type WorkerView,
} from './team-state.js';

const log = createLogger('team-webhook');

export interface TeamWebhookReply {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface TeamWebhookDeps {
  sessions: Pick<typeof sessionStore, 'getById' | 'listWorkers' | 'rename' | 'bindBoard'>;
  /** Create the worker with its materialized choice without moving the user's draft seed. */
  createSession: (opts: {
    projectId: string; sessionId: string; selection: EngineSelection; seedDefault: false; teamLeadId: string; workerName: string;
    workerBrief: string; boardId: string | null;
  }) => Promise<{ sessionId: string; channel: string }>;
  newSessionId: () => string;
  /** A worker joined `boardId`: tell clients its binding and the board's members changed. */
  boardJoined: (boardId: string, worker: { sessionId: string; channel: string }) => Promise<void>;
  deliver: (opts: Pick<DeliverToSessionOptions, 'channel' | 'text' | 'origin' | 'deliveryId'>) => Promise<void> | void;
  cancel: (channel: string) => Promise<number>;
  readSelection: (channel: string) => EngineSelection;
  /** Complete a worker's selection from the lead's (see resolveSelection). */
  resolveSelection: typeof resolveDaemonSelection;
  applySelection: typeof applyChannelSelection;
  /** Refuses a model the delegation policy does not admit. Absent: any model may be named. */
  checkModel?: CheckDelegatedModel;
  describeTeam: (leadSessionId: string) => Promise<WorkerView[]>;
  /** True while the server refuses new turns ahead of a restart. */
  held: () => boolean;
  /** Deliver a worker's report and note that its current turn reported. `no-turn` when it has no
   *  live turn: a note made then would attach to whichever turn ends next. */
  report: (workerId: string, text: string) => Promise<WorkerReportOutcome | 'no-turn'>;
  now: () => number;
}

const defaultDeps: TeamWebhookDeps = {
  sessions: sessionStore,
  createSession: (opts) => createDirectSession({
    sessionStore,
    setChannelSession: setSessionAsync,
    initConversation: async (channel, a) => { await conversationLedger.initConversation(channel, a); },
    resolveBackend: resolveBackendForChannel,
  }, opts),
  newSessionId: () => randomUUID(),
  boardJoined: async (boardId, worker) => {
    const bus = orchestrationBus();
    bus?.publish({ type: 'session.board', sessionId: worker.sessionId, channel: worker.channel });
    const board = await boardRepo.find(boardId);
    if (board) bus?.publish({ type: 'board.updated', boardId: board.id, projectId: board.projectId });
  },
  deliver: (opts) => deliverToSession(opts),
  cancel: (channel) => cancelChannelRuns(channel),
  readSelection: (channel) => readChannelSelection(channel),
  resolveSelection: (layers, partial) => resolveDaemonSelection(layers, partial),
  applySelection: (request) => applyChannelSelection(request),
  checkModel: (check) => checkDelegatedModel(check),
  describeTeam: (leadSessionId) => describeTeam(leadSessionId),
  held: () => isRebuildHeld(),
  report: async (workerId, text) => {
    const { executionId } = sessionState(workerId);
    if (!executionId) return 'no-turn';
    noteTurnReported(workerId, executionId);
    return deliverWorkerReport(workerId, text);
  },
  now: () => Date.now(),
};

class TeamError extends Error {}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function ok(text: string, extra: Record<string, unknown> = {}): TeamWebhookReply {
  return { success: true, data: { text, ...extra } };
}

async function requireLead(data: Record<string, any>, deps: TeamWebhookDeps): Promise<Session> {
  const sessionId = str(data.sessionId);
  const lead = sessionId ? await deps.sessions.getById(sessionId) : null;
  if (!isTeamLead(lead)) {
    throw new TeamError('worker tools are only available to a web session while team mode is enabled');
  }
  return lead!;
}

async function findWorker(lead: Session, name: string, deps: TeamWebhookDeps): Promise<Session> {
  if (!name) throw new TeamError('worker name required');
  const worker = (await deps.sessions.listWorkers(lead.sessionId)).find(w => w.workerName === name);
  if (!worker) throw new TeamError(`no worker named "${name}"; see worker_list`);
  return worker;
}

function runningCount(team: WorkerView[]): number {
  return team.filter(isWorkerBusy).length;
}

/** A worker cannot start a turn while the server is about to restart: say so instead of claiming
 *  a delivery the runner is going to refuse. */
function refuseWhileRestarting(deps: TeamWebhookDeps, what: string): void {
  if (!deps.held()) return;
  throw new TeamError(`the server is about to restart and is not starting new turns, so ${what}. `
    + 'Tell the user, end your turn (the restart waits for it), and try again after the restart.');
}

function capError(): TeamError {
  return new TeamError(
    `${MAX_RUNNING_WORKERS} workers are already running; wait for a report or stop one (worker_stop) first`,
  );
}

/** The model fields a spawn names: `provider/model[:thinking]`, where a provider means PI. A bare
 *  PI model name is looked up among the configured models and the catalog. */
function workerModelFields(spec: ModelSpec, backend: Backend): Partial<EngineSelection> {
  if (!spec.model) return {};
  if (backend === 'claude') return { model: spec.model };
  return spec.provider ? { provider: spec.provider, model: spec.model } : resolveModelRef(spec.model, 'pi');
}

/** Copy the lead's exact choice; another backend starts from its default or first favorite. */
function resolveWorkerSelection(lead: Session, data: Record<string, any>, deps: TeamWebhookDeps): EngineSelection {
  const own = lead.selection ?? deps.readSelection(lead.channel);
  const requested = str(data.backend);
  if (requested && requested !== 'claude' && requested !== 'pi') {
    throw new TeamError('backend must be "claude" or "pi"');
  }
  const spec = parseModelSpec(str(data.model) || undefined);
  const backend: Backend = (requested as Backend) || (spec.provider ? 'pi' : own.backend);
  const resolution = deps.resolveSelection({ request: own }, {
    ...(backend !== own.backend ? { backend } : {}),
    ...workerModelFields(spec, backend),
    ...(spec.thinking ? { thinking: spec.thinking } : {}),
  });
  if (resolution.ok === false && resolution.reason === 'no-model-for-backend') {
    throw new TeamError(`no default or favorite for the ${backend} backend; favorite a model first`);
  }
  if (resolution.ok === false) {
    const allowed = resolution.allowed?.length ? ` (allowed: ${resolution.allowed.join(', ')})` : '';
    throw new TeamError(`cannot run the worker on that model: ${resolution.reason}${allowed}`);
  }
  if (spec.model) checkWorkerModel(resolution.selection, own, deps);
  return resolution.selection;
}

/** A model the lead named, checked as resolved; its own model is the one it would inherit anyway. */
function checkWorkerModel(selection: EngineSelection, own: EngineSelection, deps: TeamWebhookDeps): void {
  try {
    deps.checkModel?.({ backend: selection.backend, model: delegationName(selection), parent: own });
  } catch (error) {
    throw new TeamError((error as Error).message);
  }
}

async function spawn(lead: Session, data: Record<string, any>, deps: TeamWebhookDeps): Promise<TeamWebhookReply> {
  const name = str(data.name);
  const prompt = str(data.prompt);
  if (!WORKER_NAME_RE.test(name)) {
    throw new TeamError('name must be a short slug: lowercase letters, digits and hyphens, at most 32 characters');
  }
  if (!prompt) throw new TeamError('prompt required');
  const existing = (await deps.sessions.listWorkers(lead.sessionId)).find(w => w.workerName === name);
  if (existing) {
    throw new TeamError(`a worker named "${name}" already exists; continue it with worker_send, or pick another name`);
  }
  if (runningCount(await deps.describeTeam(lead.sessionId)) >= MAX_RUNNING_WORKERS) throw capError();
  refuseWhileRestarting(deps, 'the worker was not created');

  const selection = resolveWorkerSelection(lead, data, deps);
  // The selection is written before the session exists, so its first turn already runs on it. A
  // lead's spawn is not a user's pick, so it leaves what the next new conversation opens on alone.
  const sessionId = deps.newSessionId();
  const applied = await deps.applySelection({ channel: `web:${sessionId}`, ...selection, seedDefault: false });
  if (!applied.ok) {
    const allowed = applied.allowed?.length ? ` (allowed: ${applied.allowed.join(', ')})` : '';
    throw new TeamError(`cannot run the worker on that model: ${applied.reason}${allowed}`);
  }
  const created = await deps.createSession({
    projectId: lead.projectId,
    sessionId,
    selection: { backend: applied.backend, provider: applied.provider, model: applied.model, thinking: applied.thinking, connection: applied.connection },
    seedDefault: false,
    teamLeadId: lead.sessionId,
    workerName: name,
    workerBrief: briefOf(prompt),
    // A worker joins its lead's board, if any.
    boardId: lead.boardId ?? null,
  });
  await deps.sessions.rename(created.sessionId, name);
  if (lead.boardId) await deps.boardJoined(lead.boardId, created);
  noteDispatch(created.sessionId, prompt, deps.now());
  await deps.deliver({ channel: created.channel, text: prompt, origin: 'team-lead', deliveryId: `team-lead:spawn:${created.sessionId}` });
  return ok(
    `Worker "${name}" started (session ${created.sessionId}). Its report will arrive as a new message; `
    + 'end your turn now unless you have other work to do.',
    { name, sessionId: created.sessionId, status: 'running' },
  );
}

async function send(lead: Session, data: Record<string, any>, deps: TeamWebhookDeps): Promise<TeamWebhookReply> {
  const message = str(data.message);
  if (!message) throw new TeamError('message required');
  const worker = await findWorker(lead, str(data.worker), deps);
  const team = await deps.describeTeam(lead.sessionId);
  const view = team.find(v => v.sessionId === worker.sessionId);
  const busy = !!view && isWorkerBusy(view);
  if (!busy && runningCount(team) >= MAX_RUNNING_WORKERS) throw capError();
  refuseWhileRestarting(deps, 'the message was not delivered');
  // Inactive when the lead opened its board, so it was left out; it joins now that it works again.
  if (!worker.boardId && lead.boardId) {
    await deps.sessions.bindBoard(worker.sessionId, lead.boardId);
    await deps.boardJoined(lead.boardId, worker);
  }
  noteDispatch(worker.sessionId, null, deps.now());
  await deps.deliver({ channel: worker.channel, text: message, origin: 'team-lead', deliveryId: `team-lead:send:${worker.sessionId}:${randomUUID()}` });
  return ok(busy
    ? `Delivered into "${worker.workerName}"'s running turn.`
    : `Delivered to "${worker.workerName}"; it starts a new turn. Its report will arrive as a new message.`);
}

function modelLabel(selection: EngineSelection): string {
  const model = selection.provider ? `${selection.provider}/${selection.model}` : selection.model;
  return `${selection.backend} ${model}${selection.thinking ? `:${selection.thinking}` : ''}`;
}

function describeOne(view: WorkerView, selection: EngineSelection, now: number): string {
  const lines = [
    `Worker "${view.name}" (session ${view.sessionId})`,
    `Status: ${statusLabel(view)}${view.inactive ? ' (inactive)' : ''}`,
    `Model: ${modelLabel(selection)}`,
  ];
  if (view.brief) lines.push(`Brief: ${view.brief}`);
  if (view.userTouched) lines.push('The user has talked to this worker directly since you last engaged it.');
  if (view.lastReport) {
    lines.push('', `Last report (${view.lastReport.status}, ${formatAge(now - view.lastReport.at)}):`,
      view.lastReport.text || '(no final reply)');
  } else {
    lines.push('', 'No report yet.');
  }
  return lines.join('\n');
}

async function list(lead: Session, data: Record<string, any>, deps: TeamWebhookDeps): Promise<TeamWebhookReply> {
  const team = await deps.describeTeam(lead.sessionId);
  const now = deps.now();
  const name = str(data.worker);
  if (name) {
    const view = team.find(v => v.name === name);
    if (!view) throw new TeamError(`no worker named "${name}"`);
    return ok(describeOne(view, deps.readSelection(view.channel), now));
  }
  if (team.length === 0) return ok('No workers yet.');
  const active = team.filter(v => !v.inactive);
  const lines = active.length > 0 ? active.map(v => rosterLine(v, now)) : ['No active workers.'];
  const inactive = inactiveLine(team, 'names');
  if (inactive) lines.push(inactive);
  return ok(lines.join('\n'));
}

async function stop(lead: Session, data: Record<string, any>, deps: TeamWebhookDeps): Promise<TeamWebhookReply> {
  const worker = await findWorker(lead, str(data.worker), deps);
  const stopped = await deps.cancel(worker.channel);
  clearDispatch(worker.sessionId);
  return ok(stopped > 0 ? 'Stopped its running turn.' : 'It had nothing running.');
}

const ACTIONS: Record<string, (lead: Session, data: Record<string, any>, deps: TeamWebhookDeps) => Promise<TeamWebhookReply>> = {
  spawn, send, list, stop,
};

/** What `report_to_lead` says back for each outcome; `delivered` and `kept` are successes. */
const REPORT_OUTCOMES: Record<WorkerReportOutcome | 'no-turn', { done: boolean; text: string }> = {
  delivered: { done: true, text: 'Delivered to the lead. Continue if there is more to do; your final reply this turn stays in your own chat.' },
  kept: { done: true, text: 'The server is about to restart: your report is kept and reaches the lead once it is back.' },
  'no-lead': { done: false, text: 'your lead is gone or team mode is off: nothing was reported' },
  'no-turn': { done: false, text: 'no turn in progress: nothing was reported' },
};

/** `report_to_lead`, the one action a worker calls: deliver a report that wakes its lead. */
async function report(data: Record<string, any>, deps: TeamWebhookDeps): Promise<TeamWebhookReply> {
  const sessionId = str(data.sessionId);
  const worker = sessionId ? await deps.sessions.getById(sessionId) : null;
  if (!isTeamWorker(worker)) throw new TeamError('report_to_lead is only available to a team worker');
  const text = str(data.text);
  if (!text) throw new TeamError('text required');
  const outcome = await deps.report(worker!.sessionId, text);
  const reply = REPORT_OUTCOMES[outcome];
  if (!reply.done) throw new TeamError(reply.text);
  return ok(reply.text, { outcome });
}

/** `/webhook/team`: the daemon side of the `cortex-workers` tools and of a worker's `report_to_lead`.
 *  Every action re-checks the caller's role under the current setting, and every action returns
 *  without waiting on a worker. */
export async function handleTeamWebhook(
  data: Record<string, any>,
  deps: TeamWebhookDeps = defaultDeps,
): Promise<TeamWebhookReply> {
  try {
    if (str(data?.action) === 'report') return await report(data, deps);
    const action = ACTIONS[str(data?.action)];
    if (!action) return { success: false, error: `unknown action: ${String(data?.action)}` };
    const lead = await requireLead(data, deps);
    return await action(lead, data, deps);
  } catch (error) {
    if (!(error instanceof TeamError)) log.error(`team ${String(data?.action)} failed: ${(error as Error).message}`);
    return { success: false, error: (error as Error).message };
  }
}
