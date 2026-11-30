// Keep-warm for Claude prompt caches.
//
// A Claude subscription session's prompt cache lives one hour past its last read. An idle session is
// often woken later than that, and the wake then rewrites its whole context at the cache-write price.
// Every few minutes this sweep finds sessions whose cache is nearing the hour and reads it once
// through a fork that leaves the session's transcript alone (agent-adapter/claude/cache-refresh.ts).
// A read restarts the hour, so the cache survives until the wake, up to a cap counted from the
// session's last model call. The cap follows how likely a wake is: `cacheKeepWarmHours` for a session
// with a pending wake (an open waitpoint, a running monitor, a busy worker, a background `agent`
// run), at most 12 hours for an idle team worker its lead may message or an idle lead, and at most 4
// hours for an ordinary session the user may return to. A cache presumed expired is left alone: refreshing it
// would write the whole uncleared context, while the wake's cold resume clears old tool output first.

import { randomUUID } from 'node:crypto';
import { createLogger } from '@core/log.js';
import { sessionSpawnCwd } from '@core/paths.js';
import { runRegistry } from '@core/run-registry.js';
import { getSettings } from '@core/settings.js';
import { shortSessionId } from '@core/short-session-id.js';
import { deferredDeliveryRepo } from '@store/deferred-delivery-repo.js';
import { effectiveBackendSessionId, sessionStore, type Session } from '@store/session-registry-repo.js';
import { hasRunningBackgroundRuns } from '@domain/agents/subagent/registry.js';
import { pendingResumes } from '@domain/costs/resume-registry.js';
import type { EngineSelection } from '@domain/agents/engine-selection.js';
import { recordCost } from '@domain/costs/cost-tracker.js';
import { quotaPauseFor } from '@domain/costs/quota-admission.js';
import { isWeeklyQuotaWindow, modelMatches } from '@domain/costs/quota-policy.js';
import { getThrottleState } from '@domain/costs/rate-limit-throttle.js';
import { resolveRunRoute, resolveRunSelection } from '@domain/runs/config-resolver.js';
import { credentialInventory, routeName } from '@domain/connections/index.js';
import { buildEngineSpec } from '@domain/runs/engine-spec.js';
import { isTeamLead, isTeamWorker } from '@domain/sessions/team.js';
import {
  cacheRefreshLaunch, runCacheRefresh, type CacheRefreshLaunch, type CacheRefreshResult,
} from '../agent-adapter/claude/cache-refresh.js';
import {
  cachePrefixIdentity, cacheSession, forgetCacheSession, lastCacheTouch, lastModelActivity, noteCacheRefresh, sameCacheModel,
} from '../agent-adapter/claude/cache-touch.js';
import { computeTranscriptPath } from '../agent-adapter/claude/transcript-path.js';
import type { EngineSpec } from '../agent-adapter/types.js';
import { conduitQueues, enqueueAndWait } from './conduit-queue.js';
import { conversationEngineRequest } from './conversation-request.js';
import { recordMaintenanceQuotaRejection } from './maintenance-quota.js';
import { countMonitors, countOpenWaitpoints, describeTeam, isWorkerBusy, type WorkerView } from './team-state.js';

const log = createLogger('cache-keep-warm');

export const KEEP_WARM_SWEEP_MS = 5 * 60_000;
/** Refresh once the cache is this old: ten minutes short of its one-hour lifetime. */
export const KEEP_WARM_REFRESH_AGE_MS = 50 * 60_000;
/** Past this the cache is presumed expired (a restart lost the refresh record, or a sweep missed
 *  the window). The window is wider than the sweep interval, so every pass-through is caught once. */
export const KEEP_WARM_MAX_AGE_MS = 58 * 60_000;
/** Below this a small session rarely returns, and a refresh chain's fixed cache write costs about
 *  as much as the cold rewrite it saves. */
export const KEEP_WARM_MIN_CONTEXT_TOKENS = 60_000;
const HOUR_MS = 60 * 60_000;
/** Caps for wakes less certain than a pending one; `cacheKeepWarmHours` still bounds both. Measured
 *  2026-11: an idle worker's chance of a message falls below a refresh's worth after about 12 hours,
 *  a user's chance of returning after about 4. */
export const IDLE_TEAM_KEEP_WARM_HOURS = 12;
export const IDLE_SESSION_KEEP_WARM_HOURS = 4;

/** Why an idle session may be woken: an event it already waits on, team work (a lead that may
 *  message a worker, or a lead the user is likely to return to), or the user coming back. */
export type WakeExpectation = 'pending' | 'team' | 'user';

const EXPECTATION_CAP: Record<WakeExpectation, number> = {
  pending: Number.POSITIVE_INFINITY,
  team: IDLE_TEAM_KEEP_WARM_HOURS,
  user: IDLE_SESSION_KEEP_WARM_HOURS,
};

/** Hours after the last model call that a session with this expectation is kept warm. */
export function keepWarmHours(expectation: WakeExpectation, maxHours: number): number {
  return Math.min(maxHours, EXPECTATION_CAP[expectation]);
}

/** `subscriptionConnections`: the Claude connections a subscription bills, whose cache lives an hour. */
export type KeepWarmSettings = { hours: number; subscriptionConnections: readonly string[] };

export interface KeepWarmTarget {
  session: Session;
  backendSessionId: string;
  selection: EngineSelection;
  cacheIdentity: string;
  /** Keep-warm cap for this session, in hours after its last model call. */
  hours: number;
}

export interface KeepWarmCostEntry {
  project: string;
  trigger: 'cache-refresh';
  cost_usd: number;
  backend: 'claude';
  connection: string;
  source: 'estimate';
  input_tokens: number;
  output_tokens: number;
  prompt_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  provider: 'anthropic';
  model: string;
  session_id: string;
}

export interface KeepWarmDeps {
  listSessions(): Promise<Session[]>;
  settings(): KeepWarmSettings;
  /** Last observed cache account/model, compatible with the current session configuration. */
  selection(session: Session): EngineSelection;
  cacheIdentity(session: Session): string | null;
  currentSession(session: Session): Promise<Session | null>;
  invalidate(target: KeepWarmTarget): void;
  /** The Claude transcript of `session`, under the cwd it spawns in. */
  transcriptPath(backendSessionId: string, session: Session): string;
  lastActivity(transcriptPath: string): number | null;
  lastTouch(transcriptPath: string, backendSessionId: string, prefix?: string): number | null;
  /** What may still wake the session; null when nothing will. */
  wakeExpectation(session: Session): Promise<WakeExpectation | null>;
  /** A turn is live or queued on the channel. A background hold alone is not busy. */
  busy(channel: string): boolean;
  runQueued<T>(channel: string, fn: () => Promise<T>): Promise<T>;
  refresh(target: KeepWarmTarget): Promise<CacheRefreshResult>;
  noteRefresh(backendSessionId: string, at: number, prefix: string, usage: { readTokens: number; writeTokens: number }): void;
  recordCost(entry: KeepWarmCostEntry): Promise<void>;
  now(): number;
}

export function largeClaudeSession(session: Session): string | null {
  const used = session.contextUsage?.usedTokens ?? 0;
  if (session.backend !== 'claude' || used < KEEP_WARM_MIN_CONTEXT_TOKENS) return null;
  return effectiveBackendSessionId(session);
}

/** Only a subscription connection caches for an hour; elsewhere the cache is gone long before a refresh. */
export function subscriptionSelection(
  session: Session, deps: KeepWarmDeps, connections: readonly string[],
): EngineSelection | null {
  let selection: EngineSelection;
  try { selection = deps.selection(session); } catch { return null; }
  return selection.backend === 'claude' && connections.includes(routeName(selection)) ? selection : null;
}

/** Due when the cache nears the hour but has not yet passed it, while the last model activity is
 *  within the cap. */
function refreshDue(target: KeepWarmTarget, deps: KeepWarmDeps): boolean {
  const transcript = deps.transcriptPath(target.backendSessionId, target.session);
  const active = deps.lastActivity(transcript);
  if (active === null) return false;
  const now = deps.now();
  const age = now - (deps.lastTouch(transcript, target.backendSessionId, target.cacheIdentity) ?? active);
  const nearingExpiry = age >= KEEP_WARM_REFRESH_AGE_MS && age < KEEP_WARM_MAX_AGE_MS;
  return now - active <= target.hours * HOUR_MS && nearingExpiry;
}

/** The session's refresh target when it is due one now, else null. Cheapest checks first. */
export async function dueTarget(
  session: Session, deps: KeepWarmDeps, settings: KeepWarmSettings,
): Promise<KeepWarmTarget | null> {
  const backendSessionId = largeClaudeSession(session);
  const expectation = backendSessionId ? await deps.wakeExpectation(session) : null;
  if (!backendSessionId || !expectation) return null;
  const selection = subscriptionSelection(session, deps, settings.subscriptionConnections);
  const cacheIdentity = deps.cacheIdentity(session);
  if (!selection || !cacheIdentity || cacheRefreshBlocked(selection, deps.now())) return null;
  const target = { session, backendSessionId, selection, cacheIdentity, hours: keepWarmHours(expectation, settings.hours) };
  return refreshDue(target, deps) && !deps.busy(session.channel) ? target : null;
}

function costEntry(target: KeepWarmTarget, result: CacheRefreshResult): KeepWarmCostEntry {
  const { usage } = result;
  return {
    project: target.session.projectId ?? 'general',
    trigger: 'cache-refresh',
    cost_usd: result.costUsd,
    backend: 'claude',
    connection: routeName(target.selection),
    source: 'estimate',
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    prompt_tokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    cache_read_tokens: usage.cacheReadTokens,
    cache_creation_tokens: usage.cacheWriteTokens,
    provider: 'anthropic',
    model: result.model ?? target.selection.model,
    session_id: target.session.sessionId,
  };
}

/** Cache refresh may bridge a five-hour soft pause, never a weekly pause or any hard block. */
export function cacheRefreshBlocked(selection: EngineSelection, now = Date.now()): boolean {
  if (quotaPauseFor(selection, 'cache-refresh')) return true;
  return getThrottleState().providers.some((provider) => provider.provider === 'anthropic'
    && (!provider.route || provider.route === routeName(selection))
    && provider.windows.some((window) => window.resetsAt * 1000 > now
      && isWeeklyQuotaWindow(window) && modelMatches(window, selection.model)));
}

/** Re-read the session and cache identity after queueing; never switch a fork onto a changed target. */
async function queuedRefresh(
  target: KeepWarmTarget, deps: KeepWarmDeps, settings: KeepWarmSettings,
): Promise<CacheRefreshResult | null> {
  const session = await deps.currentSession(target.session);
  if (!session || session.channel !== target.session.channel || effectiveBackendSessionId(session) !== target.backendSessionId) return null;
  return refreshQueuedSession(target, session, deps, settings);
}

function refreshQueuedSession(
  target: KeepWarmTarget, session: Session, deps: KeepWarmDeps, settings: KeepWarmSettings,
): Promise<CacheRefreshResult | null> {
  const selection = subscriptionSelection(session, deps, settings.subscriptionConnections);
  if (!selection || cacheRefreshBlocked(selection, deps.now())) return Promise.resolve(null);
  if (routeName(selection) !== routeName(target.selection) || selection.model !== target.selection.model
    || selection.thinking !== target.selection.thinking || deps.cacheIdentity(session) !== target.cacheIdentity) return Promise.resolve(null);
  const current = { ...target, session, selection };
  return refreshDue(current, deps) ? deps.refresh(current) : Promise.resolve(null);
}

async function recordRefresh(target: KeepWarmTarget, result: CacheRefreshResult, deps: KeepWarmDeps): Promise<boolean> {
  const id = shortSessionId(target.session.sessionId);
  await deps.recordCost(costEntry(target, result))
    .catch((error) => log.warn(`cache refresh ${id} cost not recorded: ${(error as Error).message}`));
  const { cacheReadTokens, cacheWriteTokens, cacheWrite5mTokens, cacheWrite1hTokens } = result.usage;
  log.info(`cache refresh ${id}: model ${result.model}, read ${cacheReadTokens}, write ${cacheWriteTokens}, `
    + `write5m ${cacheWrite5mTokens}, write1h ${cacheWrite1hTokens}, $${result.costUsd.toFixed(3)}, ${(result.durationMs / 1000).toFixed(1)}s`);
  if (cacheReadTokens <= 0 || !sameCacheModel(result.model, target.selection.model)) {
    deps.invalidate(target);
    return false;
  }
  deps.noteRefresh(target.backendSessionId, deps.now(), target.cacheIdentity, { readTokens: cacheReadTokens, writeTokens: cacheWriteTokens });
  return true;
}

/** One refresh, queued on the session's channel so a wake that arrives meanwhile waits for it. A
 *  turn that got into the queue first has already warmed the cache, so the refresh then skips. */
async function refreshTarget(
  target: KeepWarmTarget, deps: KeepWarmDeps, settings: KeepWarmSettings,
): Promise<boolean> {
  const id = shortSessionId(target.session.sessionId);
  let result: CacheRefreshResult | null;
  try {
    result = await deps.runQueued(target.session.channel, () => queuedRefresh(target, deps, settings));
  } catch (error) {
    await recordMaintenanceQuotaRejection(error, routeName(target.selection));
    log.warn(`cache refresh ${id} failed: ${(error as Error).message}`);
    return false;
  }
  if (!result) return false;
  return recordRefresh(target, result, deps);
}

/** One pass, one session at a time. Returns how many sessions were refreshed. */
export async function sweepCacheKeepWarm(deps: KeepWarmDeps = productionKeepWarmDeps): Promise<number> {
  const settings = deps.settings();
  if (settings.hours <= 0) return 0;
  let refreshed = 0;
  for (const session of await deps.listSessions()) {
    const target = await dueTarget(session, deps, settings);
    if (target && await refreshTarget(target, deps, settings)) refreshed++;
  }
  return refreshed;
}

// --- Production wiring ---

export interface WakeSourceDeps {
  backgroundRuns(sessionId: string): boolean;
  openWaitpoints(sessionId: string, channel: string): Promise<number>;
  monitors(sessionId: string, channel: string): Promise<number>;
  isLead(session: Session): boolean;
  isWorker(session: Session): boolean;
  team(leadSessionId: string): Promise<WorkerView[]>;
  /** Waiting for a quota reset: a queued resume or reports held back for it. */
  quotaWait(session: Session): Promise<boolean>;
}

async function waitsForQuota(session: Session): Promise<boolean> {
  if (pendingResumes().some((entry) => entry.channel === session.channel)) return true;
  const held = await deferredDeliveryRepo.pendingTargets();
  return held.some((target) => target.sessionId === session.sessionId);
}

const productionWakeSourceDeps: WakeSourceDeps = {
  backgroundRuns: hasRunningBackgroundRuns,
  openWaitpoints: countOpenWaitpoints,
  monitors: countMonitors,
  isLead: (session) => isTeamLead(session),
  isWorker: (session) => isTeamWorker(session),
  team: (leadSessionId) => describeTeam(leadSessionId),
  quotaWait: waitsForQuota,
};

/** A lead's workers that still owe it a report: running, waiting on a question, or on a waitpoint
 *  or monitor. */
async function hasPendingWorker(session: Session, deps: WakeSourceDeps): Promise<boolean> {
  if (!deps.isLead(session)) return false;
  const team = await deps.team(session.sessionId);
  return team.some((view) => isWorkerBusy(view) || view.status === 'external');
}

type PendingCheck = (session: Session, deps: WakeSourceDeps) => boolean | Promise<boolean>;

/** Events a session may already wait on, cheapest first: a background `agent` run of its own, an
 *  open waitpoint or running monitor it owns, a quota reset it will resume on, or (as a lead) a
 *  worker that has not reported back. */
const PENDING_CHECKS: PendingCheck[] = [
  (session, deps) => deps.backgroundRuns(session.sessionId),
  async (session, deps) => await deps.openWaitpoints(session.sessionId, session.channel) > 0,
  async (session, deps) => await deps.monitors(session.sessionId, session.channel) > 0,
  (session, deps) => deps.quotaWait(session),
  hasPendingWorker,
];

async function hasPendingWake(session: Session, deps: WakeSourceDeps): Promise<boolean> {
  for (const check of PENDING_CHECKS) {
    if (await check(session, deps)) return true;
  }
  return false;
}

/** What may still wake the session: a pending event; else, for a team worker or lead, team work;
 *  else the user. A scheduled run has no user to come back to. */
export async function wakeExpectation(
  session: Session, deps: WakeSourceDeps = productionWakeSourceDeps,
): Promise<WakeExpectation | null> {
  if (await hasPendingWake(session, deps)) return 'pending';
  if (deps.isWorker(session) || deps.isLead(session)) return 'team';
  return session.kind === 'scheduled' ? null : 'user';
}

/** The fork's launch, built from the request the session's next turn would run under: same agent,
 *  selection, policy and route, so its argv and env match that turn's. Its execution id is its own. */
/** The spec a conversation turn on the session would spawn with on `selection`. Keep-warm checks
 *  it against the recorded cache identity; the cache indicator predicts the next message with it. */
export function conversationTurnSpec(
  session: Session, backendSessionId: string, selection: EngineSelection,
  opts: { trigger?: string; executionId?: string } = {},
): EngineSpec {
  const request = conversationEngineRequest({
    ids: { sessionId: session.sessionId, backendSessionId, projectId: session.projectId ?? 'general' },
    channel: session.channel, session, ...(opts.trigger ? { trigger: opts.trigger } : {}),
  });
  request.selection = { ...selection };
  return buildEngineSpec(request, request.selection, {
    route: resolveRunRoute(request.selection),
    executionId: opts.executionId ?? `cache-check-${randomUUID()}`,
  });
}

export function keepWarmLaunch(target: KeepWarmTarget): CacheRefreshLaunch {
  if (cacheRefreshBlocked(target.selection)) throw new Error('Cache refresh blocked by quota');
  const spec = conversationTurnSpec(target.session, target.backendSessionId, target.selection, {
    trigger: 'cache-refresh', executionId: `cache-refresh-${randomUUID()}`,
  });
  if (cachePrefixIdentity(spec) !== target.cacheIdentity) throw new Error('Cache refresh prefix changed');
  return cacheRefreshLaunch(spec);
}

/** Preserve the last successful failover account while refusing a changed configured model. */
function cachedSelection(session: Session): EngineSelection {
  const cached = cacheSession(effectiveBackendSessionId(session) ?? '');
  if (!cached) throw new Error('Cache identity is unknown');
  const next = resolveRunSelection({ channel: session.channel, session });
  if (next.backend !== 'claude' || next.model !== cached.selection.model || next.thinking !== cached.selection.thinking) {
    throw new Error('Cache model changed');
  }
  return { ...cached.selection };
}

export const productionKeepWarmDeps: KeepWarmDeps = {
  listSessions: () => sessionStore.listRecentSessions(Number.MAX_SAFE_INTEGER),
  settings: () => {
    const settings = getSettings();
    const subscriptionConnections = credentialInventory.claudeConnections()
      .filter((view) => view.billing === 'subscription').map((view) => view.id);
    return { hours: settings.cacheKeepWarmHours, subscriptionConnections };
  },
  selection: cachedSelection,
  cacheIdentity: (session) => cacheSession(effectiveBackendSessionId(session) ?? '')?.prefix ?? null,
  currentSession: (session) => sessionStore.getById(session.sessionId),
  invalidate: (target) => forgetCacheSession(target.backendSessionId, target.cacheIdentity),
  // A conversation turn spawns in its session's cwd, which is where its transcript lives.
  transcriptPath: (backendSessionId, session) => computeTranscriptPath(sessionSpawnCwd(session), backendSessionId),
  lastActivity: lastModelActivity,
  lastTouch: lastCacheTouch,
  wakeExpectation: (session) => wakeExpectation(session),
  busy: (channel) => runRegistry.hasChannel(channel) || conduitQueues.has(channel),
  runQueued: enqueueAndWait,
  refresh: (target) => runCacheRefresh(keepWarmLaunch(target)),
  noteRefresh: noteCacheRefresh,
  recordCost,
  now: () => Date.now(),
};

let timer: NodeJS.Timeout | null = null;
let running = false;

function arm(): void {
  timer = setTimeout(async () => {
    timer = null;
    await sweepCacheKeepWarm().catch((error) => log.error(`sweep: ${(error as Error).message}`));
    if (running) arm();
  }, KEEP_WARM_SWEEP_MS);
  timer.unref?.();
}

/** Start the periodic keep-warm sweep. `cacheKeepWarmHours` is read on every pass, so turning it
 *  off or on takes effect without a restart. */
export function startCacheKeepWarm(): void {
  if (running) return;
  running = true;
  arm();
}

/** Stop the loop before the stores flush: a pass records costs. */
export function stopCacheKeepWarm(): void {
  running = false;
  if (timer) clearTimeout(timer);
  timer = null;
}
