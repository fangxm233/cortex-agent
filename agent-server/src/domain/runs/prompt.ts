import { renderPromptTemplate, promptSystemVars, resolveSystemVars } from '@core/prompt-template.js';
import { loadCortexRules } from '../memory/rules-loader.js';
import { loadUserContext } from '../memory/user-context.js';
import type { BoardPromptContext } from '../boards/board-context.js';
import { authorizedPathsBlock, type AllowedPath } from '@core/allowed-paths.js';

// --- System prompt ---

/** The system-prompt-bearing half of an {@link import('./request.js').AgentSpec}. */
export interface SystemPromptSpec {
  /** Extra system text appended after the ambient rules — a subagent role's body. */
  appendSystemPrompt?: string | null;
}

/**
 * Everything appended to the backend's own system prompt: the ambient global rules, then the
 * caller's own text, then — for a clean run — the workspace section. A subagent role reaches its
 * child through the second part — with no rules loaded, the role body is all the child sees.
 *
 * Rules and the workspace section arrive as arguments rather than being loaded here so the
 * composition stays a pure function of its inputs; {@link globalRuleBodies} and `workspacePrompt`
 * are the loaders the run layer pairs it with.
 */
export function composeSystemPrompt(
  spec: SystemPromptSpec,
  sources: { rules?: readonly string[]; workspace?: string | null } = {},
): string | undefined {
  const parts = [...(sources.rules ?? [])];
  const extra = spec.appendSystemPrompt?.trim();
  if (extra) parts.push(extra);
  if (sources.workspace) parts.push(sources.workspace);
  return parts.length > 0 ? parts.join('\n\n---\n\n') : undefined;
}

/** The ambient global rule bodies, or none when the run opts out (a frozen subagent role). */
export function globalRuleBodies(load: boolean): string[] {
  return load ? loadCortexRules() : [];
}

// --- User prompt ---

/** The user-prompt-bearing half of an {@link import('./request.js').AgentSpec}. */
export interface UserPromptSpec {
  /** Role/identity text prepended to the rendered body. */
  directive?: string | null;
  /** Template over `{{input}}` and the system variables; null/empty means "the input verbatim". */
  promptTemplate?: string | null;
}

export interface UserPromptOptions {
  /** The USER.md profile block — see {@link userProfileBlock}. */
  userContext?: string | null;
  /** Names the project a session is bound to, so the agent knows where its findings belong. */
  project?: { id: string; contextDir: string } | null;
  /** Tell the agent how to find and cite earlier sessions (`cortex session`). */
  sessionLookup?: boolean;
  /** The board this session is bound to, delivered once per binding. */
  board?: BoardPromptContext | null;
  /** Team mode, lead side: one roster line per active worker, and the unread routine updates
   *  section (`[Unread routine updates]` …) when there is one. */
  team?: TeamPromptBlock | null;
  /** Team mode, worker side: its own name and its lead's title. */
  worker?: { name: string; lead: string } | null;
  /** A clean session's authorized paths, sent on the turns its list changes. */
  authorizedPaths?: readonly AllowedPath[] | null;
  /** True when the engine session already received the prefix blocks on an earlier turn. Every
   *  prefix is then dropped: a resumed session still has them in its history, so re-sending them
   *  burns tokens and can contradict what the model was already told. */
  resumed?: boolean;
}

/**
 * Assemble one turn's user prompt: the agent's template rendered over the turn's variables, with
 * the ambient blocks the session needs in front of it.
 *
 * Prefix order is fixed — user profile, agent directive, session project, transcript location,
 * board, team or worker, authorized paths — and every block is optional. A caller that passes none gets the
 * rendered template alone, trimmed.
 */
export function composeUserPrompt(
  spec: UserPromptSpec,
  input: string,
  opts: UserPromptOptions = {},
): string {
  const body = renderPromptTemplate(spec.promptTemplate || '{{input}}', { input, ...promptSystemVars() });
  const prefixes = opts.resumed ? [] : ambientPrefixes(spec, opts);
  return [...prefixes, body].join('\n\n').trim();
}

function ambientPrefixes(spec: UserPromptSpec, opts: UserPromptOptions): string[] {
  return [
    opts.userContext,
    spec.directive ? resolveSystemVars(spec.directive) : null,
    opts.project ? buildProjectBlock(opts.project) : null,
    opts.sessionLookup ? buildTranscriptBlock() : null,
    opts.board ? buildBoardBlock(opts.board) : null,
    opts.team ? teamBlock(opts.team) : null,
    opts.worker ? buildWorkerBlock(opts.worker) : null,
    opts.authorizedPaths ? authorizedPathsBlock(opts.authorizedPaths) : null,
  ].filter((block): block is string => !!block);
}

/**
 * The user profile for conversation turns — the ONLY path that injects USER.md. Callers gate it
 * to a session's FIRST turn; resume keeps the block in backend history thereafter.
 */
export function userProfileBlock(include: boolean): string | null {
  return include ? loadUserContext() : null;
}

// --- Ambient blocks ---

function buildProjectBlock(project: { id: string; contextDir: string }): string {
  return `[Session Project] This session is bound to the project "${project.id}".\n`
    + `Project context directory: ${project.contextDir}\n`
    + `Treat messages in this session as pertaining to this project unless stated otherwise, `
    + `and record project-related findings and status updates there.`;
}

function buildTranscriptBlock(): string {
  return '[Session Transcripts] To find an earlier Cortex session by its title or by what was said in it, run '
    + '`cortex session search <query>`; read one with `cortex session show <id>` (`--help` for options). '
    + 'To point the user to a session, write [title](cortex://session/<id>); it shows as a link to that session.';
}

/** What one turn tells a team lead. `rules: false` means its history already holds the current
 *  standing rules (see {@link TEAM_BLOCK_VERSION}); `roster: null` then means the roster has not
 *  changed since it was last sent either, and only the unread updates go out. */
export interface TeamPromptBlock {
  roster: string[] | null;
  unread?: string;
  /** Absent ⇒ true: the full block with the rules. */
  rules?: boolean;
}

/** Names the [Team] rules below; a lead whose history holds another version is sent them again,
 *  as is one whose compaction dropped them. */
export const TEAM_BLOCK_VERSION = 'lead-rules-1';

function teamBlock(team: TeamPromptBlock): string | null {
  if (team.rules !== false) return buildTeamBlock(team.roster ?? [], team.unread);
  const roster = team.roster
    ? `[Team] Your workers now (the [Team] rules you were given still apply):\n${team.roster.length > 0 ? team.roster.join('\n') : '- (no active workers)'}`
    : null;
  const parts = [roster, team.unread].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** The lead's standing rules plus its live roster: sent once per session (and again after
 *  compaction or a change of the rules), with later turns carrying only a changed roster. Unread
 *  routine updates, when there are any, close the block. */
export function buildTeamBlock(roster: readonly string[], unread?: string): string {
  const block = `[Team] You lead these workers (persistent sessions you manage with the worker_* tools):
${roster.length > 0 ? roster.join('\n') : '- (no active workers)'}
Rules:
1. After dispatching work, end your turn. Worker reports wake you as they arrive; a worker's other replies do not, and appear under [Unread routine updates] on your next turn. Never poll or wait.
2. Continue a worker with worker_send when the topic and code area are the same and its context is still relevant; otherwise write a self-contained handoff and spawn a fresh one.
3. Workers bring questions and plans needing approval in their reports: answer or approve them yourself with worker_send; ask the user with cortex_ask_user only when you are unsure what they would want.
4. Do not run repeated review loops on a worker's output.`;
  return unread ? `${block}\n\n${unread}` : block;
}

/** Names the [Worker] rules below; a worker whose history holds another version is sent them again. */
export const WORKER_BLOCK_VERSION = 'report-to-lead';

/** A worker's orientation: its first turn, and again whenever its history lacks these rules. */
export function buildWorkerBlock(worker: { name: string; lead: string }): string {
  return `[Worker] You are worker "${worker.name}" of the lead session "${worker.lead}". `
    + 'Reach the lead with report_to_lead: the report is delivered at once and wakes the lead, and you '
    + 'may call it mid-turn and keep working. Your final reply stays in your own chat; the lead sees it '
    + 'only as an unread routine update, or as a report when the turn ends with nothing running and no '
    + 'waitpoint or monitor left to wake you. Report results, milestones, failures, blockers, questions '
    + 'and plans needing approval; skip acknowledgements and "still running". You have no ask-user or '
    + 'plan-approval tool: put the question or plan in a report and end your turn; the lead answers '
    + 'with a message. The user may also open this session and talk to you directly; report anything '
    + 'from that the lead needs to know. Keep reports concise: conclusions, output paths, open items. '
    + 'You cannot create workers yourself.';
}

/** Names the board and the editing etiquette; the component classes live in the board skill. */
export function buildBoardBlock(b: BoardPromptContext): string {
  return [
    `[Board] This session is bound to the board "${b.title}" (${b.id}).`,
    `Board directory: ${b.dir}`,
    `  board.html — the page body you edit (HTML, body content only); images go in assets/`,
    `  decisions.jsonl — written by the server from send_decision; do not edit`,
    '',
    'Read board.html before anything else. Update it at milestones and whenever the status '
    + 'changes. Take every time you write from the clock (current_time), never from memory. '
    + 'Prefer the preset component classes from the board skill.',
  ].join('\n');
}
