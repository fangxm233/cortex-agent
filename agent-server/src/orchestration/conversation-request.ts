import { createHash, randomUUID } from 'node:crypto';
import type { DownloadedFile } from '@platform/index.js';
import type { AttachmentFailure } from './routing/file-handler.js';
import { getDefaultAgent } from '@domain/agents/index.js';
import { resolveRunLogin } from '@domain/runs/config-resolver.js';
import { FALLBACK_ENVIRONMENT, resolveEnvironmentByName } from '@domain/agents/environments/index.js';
import {
  composeUserPrompt, TEAM_BLOCK_VERSION, userProfileBlock, WORKER_BLOCK_VERSION, type TeamPromptBlock,
} from '@domain/runs/prompt.js';
import { resolveSystemVars } from '@core/prompt-template.js';
import { shortSessionId } from '@core/short-session-id.js';
import { sessionEvidenceContext } from '@domain/benchmark/session-evidence.js';
import { fromAgentSlot } from '@domain/runs/spec-loader.js';
import { DIRECT_RUN_POLICY } from '@domain/runs/builders.js';
import { projectStore } from '@domain/projects/index.js';
import type { Project } from '@domain/projects/index.js';
import { loadBoardPromptContext, type BoardPromptContext } from '@domain/boards/board-context.js';
import { sessionStore, type Session } from '@store/session-registry-repo.js';
import { cleanWorkspaceOf, copyIntoInputs } from '@core/workspace.js';
import { allowedPathsKey, allowedPathsToDeliver, type AllowedPath } from '@core/allowed-paths.js';
import { cleanRunPolicy } from '@domain/runs/clean-mode.js';
import { isTeamLead, isTeamWorker } from '@domain/sessions/team.js';
import { expandSessionRefs } from '@domain/sessions/session-reference.js';
import { describeTeam, inactiveLine, rosterLine, type WorkerView } from './team-state.js';
import { takeUnreadDigest } from './team-inbox.js';
import type { AgentSpec, RunRequest } from '@domain/runs/request.js';
import type { ResolvedEnvironment } from '@core/types/environment-types.js';
import {
  buildPrompt as buildAgentPrompt, formatAttachmentFailures,
} from '../agent-adapter/normalize/prompt-builder.js';

/** The ids the caller has already resolved for this turn — the Turn's own `TurnSessionIds`. */
export interface ConversationSessionIds {
  /** Stable Cortex tracking id for this session (UI identity, execution-record + publish key).
   *  Null only on the degenerate edit retry of a channel that has no session. */
  sessionId: string | null;
  /** Backend resume target (the backend CLI's own session id), or null for a fresh session. */
  backendSessionId: string | null;
  /** Resolved session name for this turn. */
  /** The project this session is bound to (from the session registry record). */
  projectId: string;
}

/**
 * One turn on a session's live engine. Every surface that opens such a turn — a user message, an
 * edit retry, an ask-user answer — builds its request here, because the pool respawns the engine
 * when two requests disagree on anything that decides it (agent tools and plugins, worker tools,
 * the interaction bridge).
 */
export interface PrepareConversationRequestOptions {
  ids: ConversationSessionIds;
  channel: string;
  /** The session record, read once by the caller for the whole turn; null when there is none. */
  session: Session | null;
  /** The text the agent answers (without the default agent's directive). */
  userMessage: string;
  quotaPurpose?: 'human' | 'automatic';
  /** Who wrote the message (`deliveryPurpose`): only a person's message expands the sessions it
   *  links. Absent ⇒ automatic, so the links stay plain text. */
  authoredBy?: 'human' | 'automatic';
  files?: DownloadedFile[];
  /** Attachments the platform refused to hand over; named in the prompt so the agent cannot
   *  answer as though the user had sent nothing. */
  failedFiles?: AttachmentFailure[];
  /** Execution trigger of a surface other than a plain message (`edit-retry`, `ask-user-question`).
   *  Absent ⇒ the session's own (see {@link conversationTrigger}). */
  trigger?: string;
  /** Receives the backend-ready prompt after context and attachment paths are assembled. */
  onPromptBuilt?: ((prompt: string) => void) | null;
}

export interface PreparedRequest {
  request: RunRequest;
  /** The backend-ready prompt (context + attachment paths); debug/history use only. */
  backendPrompt: string;
}

function buildBackendPrompt(prompt: string, files: DownloadedFile[]): string {
  return buildAgentPrompt(prompt, files.map(attachmentOf));
}

/**
 * Whether the surface wants a background hold. The conversation path never waits inline, so both
 * `hold` and `none` resolve `awaitBackground:false`; this only names the surface's intent for the
 * run record. `shouldHoldForBg` / `shouldHoldWebForBg` still make the final call once the result
 * (and its pending-task counts) is known.
 */
function conversationBackgroundPolicy(channel: string): 'hold' | 'none' {
  return channel.startsWith('slack:') || channel.startsWith('feishu:') || channel.startsWith('web:')
    ? 'hold'
    : 'none';
}

/**
 * Decide whether (and which) project context to inject into the conversation prompt.
 * Returns the {id, contextDir} pair for composeUserPrompt, or null to inject nothing.
 *
 * Injection is deliberately narrow: only the FIRST turn (fresh backend session — resume keeps it
 * in history) of a Web UI direct session (`web:` channel — the only path where the user explicitly
 * binds the session to a project at create time), and only for real user projects (the `general`
 * umbrella carries no signal). Unknown/deleted project ids inject nothing rather than a dead path.
 * An agent with `projectContext: false` opts out of the block entirely — "record your findings in
 * the project" is operational noise in an environment built for something else.
 */
export function resolveConversationProject(args: {
  channel: string;
  projectId: string;
  isFreshSession: boolean;
  projectContext?: boolean;
  store?: Pick<typeof projectStore, 'get'>;
}): { id: string; contextDir: string } | null {
  const store = args.store ?? projectStore;
  if (args.projectContext === false) return null;
  if (!args.isFreshSession) return null;
  if (!args.channel.startsWith('web:')) return null;
  const project: Project | undefined = store.get(args.projectId);
  if (!project || project.kind === 'general') return null;
  return { id: project.id, contextDir: project.contextDir };
}

/**
 * The policy one conversation turn opens under: the shared direct-run policy, the surface's own
 * background intent, and the execution-environment fields the agent template declares.
 *
 * Every environment default equals what {@link DIRECT_RUN_POLICY} already said, so an agent that
 * declares none of them produces that constant field for field — which is why adding the fields
 * changed no existing session. `skills` and `settingSources` stay `undefined` rather than being
 * defaulted here: absent means "whatever the backend loads on its own", and only the agent that
 * opts out has an opinion.
 */
export function conversationRunPolicy(
  agentConfig: ResolvedEnvironment,
  opts: { channel: string; clean?: boolean },
): RunRequest['policy'] {
  const policy: RunRequest['policy'] = {
    ...DIRECT_RUN_POLICY,
    background: conversationBackgroundPolicy(opts.channel),
    hooks: agentConfig.disableHooks !== true,
    loadRules: agentConfig.loadRules !== false,
    skills: agentConfig.skills,
    settingSources: agentConfig.settingSources,
    mcpComposition: agentConfig.mcpComposition ?? 'direct',
    mcpToolAllowlist: agentConfig.mcpToolAllowlist,
  };
  // A clean session keeps its agent's tools and skills but none of the Cortex context.
  return opts.clean ? cleanRunPolicy(policy) : policy;
}

/**
 * Which agent — which execution environment — a conversation turn opens under.
 *
 * The chain follows the session's own choice (what the composer set, or what
 * `!agent` recorded on the session), then the channel's selection, then the global default, then
 * `main`. `getDefaultAgent(channel)` already folds the middle two together.
 *
 * A candidate that no longer resolves is SKIPPED rather than fatal: an agent renamed or deleted
 * since it was persisted must not kill every turn of the session that named it.
 */
export function resolveConversationAgent(
  candidates: ReadonlyArray<string | null | undefined>,
  resolve: (name: string) => ResolvedEnvironment | null = resolveEnvironmentByName,
): { agentName: string; agentConfig: ResolvedEnvironment } {
  for (const name of [...candidates, FALLBACK_ENVIRONMENT]) {
    if (!name) continue;
    const agentConfig = resolve(name);
    if (agentConfig) return { agentName: name, agentConfig };
  }
  throw new Error(`Unknown default agent: ${FALLBACK_ENVIRONMENT}`);
}

/** The parts of the session record that decide how a turn is attributed. */
type SessionRunFacts = Pick<Session, 'origin' | 'scheduleId'>;

/**
 * How a turn is attributed. A schedule's run — a session its fire opened, not yet adopted by a reply
 * — runs as a scheduled execution of that schedule: that is what the scheduler reads to skip a fire
 * while the previous run is still going, and what its cost records attribute to the schedule.
 * Every other turn is the user's.
 */
export function conversationTrigger(session: Partial<SessionRunFacts> | null): Pick<
  RunRequest['context'], 'trigger' | 'executionKind' | 'scheduleTaskId'
> {
  if (session?.origin === 'scheduled' && session.scheduleId) {
    return { trigger: 'scheduled', executionKind: 'scheduled', scheduleTaskId: session.scheduleId };
  }
  return { trigger: 'user', executionKind: 'local', scheduleTaskId: null };
}

type BoardSessionFields = Pick<Session, 'sessionId' | 'boardId' | 'boardBlockFor'>;

/**
 * The [Board] block payload for this turn, or null when nothing needs delivering.
 *
 * Delivery follows the binding, not the session's age: a session bound mid-conversation (a lead
 * opening a board, its workers bound with it) gets the block on its next turn. The marker records
 * which board was delivered; compaction clears it, so the block comes back after the delivered
 * copy is dropped. `isFreshSession` forces delivery: a spawn that died before writing history
 * leaves the marker set against a conversation that does not contain the block. A board whose
 * record is gone is not injected. Best-effort: any failure injects nothing rather than failing the
 * turn.
 */
export async function resolveConversationBoard(
  session: BoardSessionFields | null,
  args: { isFreshSession?: boolean },
  deps: {
    load?: typeof loadBoardPromptContext;
    markDelivered?: (sessionId: string, boardId: string) => Promise<unknown>;
  } = {},
): Promise<BoardPromptContext | null> {
  try {
    const boardId = session?.boardId;
    if (!session || !boardId) return null;
    if (!args.isFreshSession && boardId === session.boardBlockFor) return null;
    const context = await (deps.load ?? loadBoardPromptContext)(boardId);
    if (!context) return null;
    const mark = deps.markDelivered
      ?? ((id: string, value: string) => sessionStore.markBoardBlockDelivered(id, value));
    await mark(session.sessionId, boardId);
    return context;
  } catch {
    return null;
  }
}

type AllowedPathsSessionFields = Pick<
  Session, 'sessionId' | 'clean' | 'workspaceDir' | 'allowedPaths' | 'allowedPathsBlockFor'
>;

/**
 * The `[Authorized Paths]` list this turn owes a clean session, or null when nothing is owed.
 *
 * Same delivery-marker technique as the board block: the marker records which list the backend
 * history holds, so a list changed between turns goes out on the next one — once even when it has
 * become empty — and an unchanged list is not repeated. A fresh conversation gets the list when it
 * has one. The marker always ends up naming the current list. Best-effort: a failure injects
 * nothing rather than failing the turn.
 */
export async function resolveConversationAllowedPaths(
  session: AllowedPathsSessionFields | null,
  args: { isFreshSession?: boolean },
  deps: { markDelivered?: (sessionId: string, key: string | null) => Promise<unknown> } = {},
): Promise<AllowedPath[] | null> {
  try {
    if (!session || cleanWorkspaceOf(session) === null) return null;
    const list = session.allowedPaths ?? [];
    const delivered = session.allowedPathsBlockFor ?? null;
    const owed = allowedPathsToDeliver(list, delivered, !!args.isFreshSession);
    const key = allowedPathsKey(list);
    if (key !== delivered) {
      const mark = deps.markDelivered
        ?? ((id: string, value: string | null) => sessionStore.markAllowedPathsBlockDelivered(id, value));
      await mark(session.sessionId, key);
    }
    return owed;
  } catch {
    return null;
  }
}

type TeamSessionFields = Pick<Session, 'sessionId' | 'teamLeadId' | 'workerName' | 'workerBlockFor'>;

interface TeamBlockDeps {
  getSession?: (id: string) => Promise<Pick<Session, 'sessionId' | 'label'> | null>;
  /** Record that this version of the [Worker] rules (or, for a lead, of the [Team] rules and
   *  roster) is now in the session's history. */
  markWorkerBlock?: (sessionId: string, version: string) => Promise<unknown>;
  describeTeam?: (leadSessionId: string) => Promise<WorkerView[]>;
  /** The lead's unread routine updates section, now marked read ('' when none). */
  takeUnread?: (leadSessionId: string) => Promise<string>;
  now?: () => number;
}

/**
 * The lead's delivery marker: which [Team] rules version and which roster its history holds, as
 * `<version>#<roster key>`. It lives in `workerBlockFor`, which a lead never uses for anything else
 * (a lead is never a worker), and compaction clears it with the worker marker — so the rules come
 * back once the delivered copy is dropped.
 */
function leadMarker(rosterKey: string): string {
  return `${TEAM_BLOCK_VERSION}#${rosterKey}`;
}

function parseLeadMarker(marker: string | null | undefined): { version: string | null; rosterKey: string | null } {
  if (!marker) return { version: null, rosterKey: null };
  const at = marker.indexOf('#');
  return at < 0 ? { version: marker, rosterKey: null } : { version: marker.slice(0, at), rosterKey: marker.slice(at + 1) };
}

/** What the roster says, ignoring the report ages that tick between turns: a report counts as
 *  news when its timestamp changes, not when it grows a minute older. */
function rosterKeyOf(active: WorkerView[], folded: string | null): string {
  const stable = [...active.map(v => [rosterLine(v, v.lastReport?.at ?? 0), v.lastReport?.at ?? null]), folded];
  return createHash('sha1').update(JSON.stringify(stable)).digest('hex').slice(0, 12);
}

/** What the lead's turn owes it: the standing rules once (per session, rules version and
 *  compaction), the roster when it changed since it was sent, and any unread routine updates.
 *  Null when there is nothing to say — in particular for a lead that has never had an active
 *  worker or unread news. */
async function leadTeam(
  session: TeamSessionFields, args: { isFreshSession?: boolean }, deps: TeamBlockDeps,
): Promise<TeamPromptBlock | null> {
  const leadId = session.sessionId;
  const team = await (deps.describeTeam ?? describeTeam)(leadId);
  const active = team.filter(v => !v.inactive);
  const unread = await (deps.takeUnread ?? (async (id: string) => (await takeUnreadDigest(id)).text))(leadId);
  const delivered = parseLeadMarker(args.isFreshSession ? null : session.workerBlockFor);
  const rules = delivered.version !== TEAM_BLOCK_VERSION;
  // No worker and no news: a lead that was never told about a team is told nothing.
  if (rules && active.length === 0 && !unread) return null;
  const folded = inactiveLine(team, 'count');
  const rosterKey = rosterKeyOf(active, folded);
  const rosterChanged = rules || delivered.rosterKey !== rosterKey;
  if (!rosterChanged && !unread) return null;
  if (rosterChanged) {
    const mark = deps.markWorkerBlock ?? ((id: string, value: string) => sessionStore.markWorkerBlockDelivered(id, value));
    await mark(leadId, leadMarker(rosterKey));
  }
  const now = (deps.now ?? Date.now)();
  const roster = rosterChanged ? [...active.map(v => rosterLine(v, now)), ...(folded ? [folded] : [])] : null;
  return { roster, ...(unread ? { unread } : {}), ...(rules ? {} : { rules: false }) };
}

/**
 * The team-mode blocks for this turn. A lead gets the [Team] rules with its roster once — on its
 * first turn with an active worker or unread routine updates, and again after compaction or a
 * change of the rules — then only the roster when it changes and the unread updates when there are
 * any (they are read from then on). A worker gets the [Worker] orientation on its first turn and
 * whenever its history lacks the current rules (an upgrade changed them, or compaction dropped
 * them); resume keeps it otherwise. Best-effort: a failure injects nothing.
 */
export async function resolveConversationTeam(
  session: TeamSessionFields | null,
  args: { teamLead?: boolean; isFreshSession?: boolean },
  deps: TeamBlockDeps = {},
): Promise<{ team: TeamPromptBlock | null; worker: { name: string; lead: string } | null }> {
  const none = { team: null, worker: null };
  try {
    if (!session) return none;
    if (args.teamLead) return { team: await leadTeam(session, args, deps), worker: null };
    if (!isTeamWorker(session)) return none;
    return { team: null, worker: await workerOrientation(session, args, deps) };
  } catch {
    return none;
  }
}

/** The [Worker] block's fields when this turn owes them, recording the delivery; else null. */
async function workerOrientation(
  session: TeamSessionFields, args: { isFreshSession?: boolean }, deps: TeamBlockDeps,
): Promise<{ name: string; lead: string } | null> {
  if (!args.isFreshSession && session.workerBlockFor === WORKER_BLOCK_VERSION) return null;
  const getSession = deps.getSession ?? ((id: string) => sessionStore.getById(id));
  const lead = await getSession(session.teamLeadId!);
  if (!lead) return null;
  const mark = deps.markWorkerBlock ?? ((id: string, version: string) => sessionStore.markWorkerBlockDelivered(id, version));
  await mark(session.sessionId, WORKER_BLOCK_VERSION);
  return { name: session.workerName ?? shortSessionId(session.sessionId), lead: lead.label ?? shortSessionId(lead.sessionId) };
}

/** The user prompt with the ambient blocks this turn owes the session. */
async function composeConversationPrompt(
  opts: PrepareConversationRequestOptions,
  agent: { config: ResolvedEnvironment; spec: AgentSpec },
  state: { teamLead: boolean },
): Promise<string> {
  const { backendSessionId, projectId } = opts.ids;
  // USER.md, the project and the session-lookup pointer go out on a session's FIRST turn only (no
  // backend session yet): resume keeps them in history, so re-sending them just wastes tokens.
  const isFreshSession = backendSessionId === null;
  // A clean session is told nothing that points outside its workspace: no project, no session
  // lookup, no board. The user profile, the directive and team blocks still go out.
  const clean = cleanWorkspaceOf(opts.session) !== null;
  const composed = composeUserPrompt(agent.spec, opts.userMessage, {
    userContext: userProfileBlock(isFreshSession),
    project: clean ? null : resolveConversationProject({
      channel: opts.channel, projectId, isFreshSession, projectContext: agent.config.projectContext,
    }),
    sessionLookup: isFreshSession && !clean,
    // Once per board binding rather than once per session (see resolveConversationBoard).
    board: clean ? null : await resolveConversationBoard(opts.session, { isFreshSession }),
    // Team mode: the lead's rules once and its roster when it changes, a worker's orientation once.
    ...(await resolveConversationTeam(opts.session, { teamLead: state.teamLead, isFreshSession })),
    // A clean session's authorized paths, on the turns the list changes.
    authorizedPaths: await resolveConversationAllowedPaths(opts.session, { isFreshSession }),
  });
  // Sessions the message links reach the agent as snapshots; the message itself stays as typed.
  const references = await expandSessionRefs(opts.userMessage, {
    currentSessionId: opts.ids.sessionId, authoredBy: opts.authoredBy ?? 'automatic',
    workspace: cleanWorkspaceOf(opts.session),
  });
  // The backend composes the real prompt from `prompt.text` + `prompt.attachments`, so a download
  // failure has to ride the TEXT to reach the model — `backendPrompt` is the debug echo.
  return `${formatAttachmentFailures(opts.failedFiles ?? [])}${references}${composed}`;
}

/** The options that decide a turn's engine: whose session, on which channel, opened by which
 *  surface. A command on the live engine (compaction) has exactly these. */
export type ConversationEngineOptions = Pick<
  PrepareConversationRequestOptions, 'ids' | 'channel' | 'session' | 'trigger' | 'quotaPurpose'
>;

interface ConversationShape {
  /** The turn's request with an empty prompt. */
  request: RunRequest;
  agentConfig: ResolvedEnvironment;
  teamLead: boolean;
}

/** How a turn on the session is attributed and which engine-side features it carries. */
function conversationContext(
  opts: ConversationEngineOptions,
  state: { teamLead: boolean; teamWorker: boolean },
): RunRequest['context'] {
  const own = conversationTrigger(opts.session);
  return {
    channel: opts.channel,
    // Cost/execution go to the session's bound project, never a re-derivation from the text.
    project: opts.ids.projectId,
    // A scheduled run stays user-initiated: it is an ordinary session the user reads and may reply
    // to, so it pauses and resumes on a rate limit exactly like one.
    isUserInitiated: true,
    ...(opts.quotaPurpose ? { quotaPurpose: opts.quotaPurpose } : {}),
    ...(state.teamLead ? { teamLead: true } : {}),
    ...(state.teamWorker ? { teamWorker: true } : {}),
    ...own,
    // Another surface opening a turn on the session records itself as the trigger.
    ...(opts.trigger ? { trigger: opts.trigger } : {}),
  };
}

/** Everything about a turn's request except what it says. */
function conversationShape(opts: ConversationEngineOptions): ConversationShape {
  const { session, channel } = opts;
  const { agentConfig } = resolveConversationAgent([session?.agentName ?? null, getDefaultAgent(channel)]);
  const workspace = cleanWorkspaceOf(session);
  const policy = conversationRunPolicy(agentConfig, { channel, clean: workspace !== null });
  // Team mode: a lead's engine loads the worker tools, a worker's loads `report_to_lead`.
  const teamLead = isTeamLead(session);
  const teamWorker = isTeamWorker(session);
  const request: RunRequest = {
    runId: randomUUID(),
    session: {
      sessionId: opts.ids.sessionId,
      backendSessionId: opts.ids.backendSessionId,
      // Hazard (a): the pool key must stay the channel, byte-identical to what every interactive
      // turn has opened its engine under — changing it would silently re-pool every live session.
      engineKey: channel,
    },
    ...resolveRunLogin({ channel, session }),
    // A clean session runs in its workspace for life: Claude finds the transcript to resume by cwd.
    ...(workspace ? { cwd: workspace } : {}),
    spec: fromAgentSlot(agentConfig, { mcpComposition: policy.mcpComposition }),
    prompt: { text: '' },
    context: conversationContext(opts, { teamLead, teamWorker }),
    policy,
  };
  attachBenchmarkEvidence(request);
  return { request, agentConfig, teamLead };
}

/** Assemble the `RunRequest` for one turn on a session's live engine (see the options' doc). */
export async function prepareConversationRequest(
  opts: PrepareConversationRequestOptions,
): Promise<PreparedRequest> {
  const { request, agentConfig, teamLead } = conversationShape(opts);
  const prompt = await composeConversationPrompt(
    opts, { config: agentConfig, spec: request.spec }, { teamLead },
  );
  const files = await filesForSession(opts.session, opts.files ?? []);
  const backendPrompt = buildBackendPrompt(prompt, files);
  opts.onPromptBuilt?.(backendPrompt);
  request.prompt = { text: prompt, attachments: files.map(attachmentOf) };
  return { request, backendPrompt };
}

/**
 * The request a command on a session's live engine runs under: the request the session's next turn
 * would run under, without a prompt. The pool compares identities, so this is the only way such a
 * command is handed the session's own engine rather than a respawned one. Composes no prompt, and
 * so delivers no ambient block (the [Board] marker is left alone).
 */
export function conversationEngineRequest(opts: ConversationEngineOptions): RunRequest {
  return conversationShape(opts).request;
}

/** A clean session's files are copied into its workspace's `inputs/`, so the paths the agent is
 *  given are inside the folder it may read. Every other session's files pass through. */
async function filesForSession(session: Session | null, files: DownloadedFile[]): Promise<DownloadedFile[]> {
  const workspace = cleanWorkspaceOf(session);
  if (!workspace) return files;
  return Promise.all(files.map(async (file) => ({
    ...file, localPath: await copyIntoInputs(workspace, file.localPath, file.name),
  })));
}

function attachmentOf(file: DownloadedFile): { mimeType: string; path: string; name: string } {
  return { mimeType: file.mimetype, path: file.localPath, name: file.name };
}

/** A production benchmark session: every run it opens is an attempt the trial's evidence records. */
function attachBenchmarkEvidence(request: RunRequest): void {
  const evidenceContext = request.session.sessionId ? sessionEvidenceContext(request.session.sessionId) : null;
  if (!evidenceContext) return;
  request.benchmark = {
    evidenceContext,
    identityDirective: request.spec.directive ? resolveSystemVars(request.spec.directive) : '',
  };
}
