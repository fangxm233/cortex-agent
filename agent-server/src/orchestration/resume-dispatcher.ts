import type { PlatformAdapter } from '@platform/index.js';
import { getSettings } from '@core/settings.js';
import { buildResumeReminder } from '@core/resume-reminder.js';
import type { EventBus } from '@events/index.js';
import {
  getResumeCount, peekReadyResumes, pendingResumes, requeueResume, takeResume, type ResumeEntry,
} from '@domain/costs/resume-registry.js';
import { getThrottleState } from '@domain/costs/rate-limit-throttle.js';
import { throttleKey } from '@domain/costs/throttle-key.js';
import { startsOnFreeLogin } from '@domain/runs/account-failover.js';
import { resolveRunSelection } from '@domain/runs/config-resolver.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { agentRunner } from './agent-runner.js';
import { deliverToSession } from './session-gateway.js';
import { acquireSessionUse } from '@domain/sessions/session-use.js';
import { runRegistry } from '@core/run-registry.js';
import { createLogger } from '@core/log.js';
import { dispatchDeferredDeliveries } from './deferred-dispatcher.js';
import { deferredDeliveries } from './deferred-delivery.js';
import { quotaTurnContext, turnQuotaPause } from './quota-turn-admission.js';
import { conduitQueues } from './conduit-queue.js';
import { dispatchStagger, UNKNOWN_ACCOUNT, type DispatchStagger } from './dispatch-stagger.js';
import { orchestrationBus } from './runtime.js';
import { hasAutoResendable, resendHeldHumanInput } from './quota-unsent-resend.js';

const log = createLogger('resume-dispatcher');

/** Auto-resume feature gate. */
export function isAutoResumeEnabled(): boolean {
  return getSettings().autoResume;
}

export interface ResumeDeps {
  /** What may start now, left in the registry until `take` claims it at its own start. */
  peekReady: (activeProviders: string[], switchable: ReadonlySet<string>, held?: ReadonlySet<string>) => ResumeEntry[];
  /** Remove one peeked entry; false when it is no longer the queued one. */
  take: (entry: ResumeEntry) => boolean;
  activeProviders: () => string[];
  pending: () => ResumeEntry[];
  /** Whether a waiting conversation can go on now on a free login other than the one it hit. */
  canContinue: (entry: ResumeEntry) => Promise<boolean>;
  canStart: (entry: ResumeEntry) => Promise<boolean>;
  route: (ctx: Parameters<typeof agentRunner.route>[0]) => Promise<void>;
  channelBusy: (channel: string) => boolean;
  acquireSessionUse: (sessionId: string) => Promise<(() => void) | null>;
  delay: (ms: number) => Promise<void>;
  /** Puts back an entry that could not start yet. */
  requeue: (entry: ResumeEntry) => void;
  stagger: DispatchStagger;
  /** Tell listeners the held set changed; called once per pass that took anything. */
  announce: () => void;
  /** Send again the chat-platform messages a quota hold kept; returns the channels used. */
  resendHuman: (adapter: PlatformAdapter) => Promise<Set<string>>;
}

function defaultDeps(): ResumeDeps {
  return {
    peekReady: peekReadyResumes,
    take: takeResume,
    activeProviders: () => getThrottleState().providers.map((entry) => throttleKey(entry.provider, entry.route)),
    pending: pendingResumes,
    canContinue: sessionContinues,
    canStart: sessionAdmitted,
    route: (ctx) => agentRunner.route(ctx),
    // Subagent children ride on their parent's channel and outlive its turn; counting them read an
    // idle conversation as busy, which dropped its direct resume.
    channelBusy: (ch) => conduitQueues.has(ch) || runRegistry.getOwnByChannel(ch).length > 0,
    acquireSessionUse: (sessionId) => acquireSessionUse(sessionId),
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    requeue: requeueResume,
    stagger: dispatchStagger,
    announce: announceHeldChange,
    resendHuman: (target) => resendHeldHumanInput(target),
  };
}

function entryKey(e: ResumeEntry): string {
  return `direct ${e.channel}`;
}

/** The account an entry waits on, for the per-account stagger. */
function accountKey(entry: ResumeEntry): string {
  return entry.provider ?? UNKNOWN_ACCOUNT;
}

/** Read from the session's selection now: the login the conversation hit may still be limited
 *  while another of its logins is free. */
async function sessionContinues(entry: ResumeEntry): Promise<boolean> {
  if (!getSettings().accountFailover || !entry.trackSessionId) return false;
  try {
    const session = await sessionStore.getById(entry.trackSessionId);
    return !!session && startsOnFreeLogin(resolveRunSelection({ channel: entry.channel, session }), { quotaPurpose: 'automatic' });
  } catch (e) {
    log.warn(`Failover check failed (${entryKey(entry)}): ${(e as Error).message}`);
    return false;
  }
}

async function switchableChannels(deps: ResumeDeps): Promise<Set<string>> {
  const channels = new Set<string>();
  for (const entry of deps.pending()) {
    if (await deps.canContinue(entry)) channels.add(entry.channel);
  }
  return channels;
}

type ResumeDispatch = (adapter: PlatformAdapter) => Promise<void>;

// --- One pass at a time ---
// Wakes come in bursts (every settled run, every quota reading, every held-set change). Each used
// to start its own pass, and overlapping passes each counted their stagger from zero. Now one pass
// runs; a wake during it asks for exactly one more pass after it.
let running: Promise<void> | null = null;
let dirty = false;
/** Set while this module announces its own change, so that announcement does not wake it again. */
let announcing = false;

/** Run a dispatch pass now, or once more after the one in flight. Never throws. */
export function requestResumeDispatch(adapter: PlatformAdapter, dispatch: ResumeDispatch = dispatchPendingResumes): Promise<void> {
  if (running) {
    dirty = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        dirty = false;
        try {
          await dispatch(adapter);
        } catch (error) {
          log.error(`Resume dispatch failed: ${(error as Error).message}`);
        }
      } while (dirty);
    } finally {
      running = null;
    }
  })();
  return running;
}

function announceHeldChange(): void {
  announcing = true;
  try {
    orchestrationBus()?.publish({ type: 'rate-limit.changed' });
  } finally {
    announcing = false;
  }
}

export function registerResumeWakeOnAgentSettle(
  bus: EventBus,
  adapter: PlatformAdapter,
  dispatch: ResumeDispatch = (a) => requestResumeDispatch(a),
  hasWaiting: () => boolean | Promise<boolean> = () => true,
): () => void {
  const wake = () => {
    if (announcing) return;
    void (async () => {
      if (await hasWaiting()) await dispatch(adapter);
    })().catch((error) => log.warn(`Resume wake failed: ${(error as Error).message}`));
  };
  const completed = bus.subscribe('agent.completed', wake);
  const failed = bus.subscribe('agent.failed', wake);
  const superseded = bus.subscribe('agent.superseded', wake);
  // A waiting conversation may go on on another login the moment it is recorded or a login's
  // state changes; no window reset of its own will wake it.
  const changed = bus.subscribe('rate-limit.changed', wake);
  return () => {
    completed.unsubscribe();
    failed.unsubscribe();
    superseded.unsubscribe();
    changed.unsubscribe();
  };
}

/** Whether a dispatch pass has anything to look at: a queued resume or a held delivery. */
export async function hasHeldWork(): Promise<boolean> {
  return getResumeCount() > 0 || (await deferredDeliveries.repo.pendingTargets()).length > 0
    || await hasAutoResendable();
}

/** What may start now and has not been tried this pass. With auto-resume off only account
 *  failover's entries start — the user turned that on separately; the rest stay queued. */
interface ReadyView { switchable: Set<string>; held: Set<string> }

async function readyView(deps: ResumeDeps): Promise<ReadyView> {
  const switchable = await switchableChannels(deps);
  return { switchable, held: await heldChannels(deps, switchable) };
}

function readyEntries(deps: ResumeDeps, view: ReadyView, tried: ReadonlySet<string>): ResumeEntry[] {
  const ready = deps.peekReady(deps.activeProviders(), view.switchable, view.held).filter((entry) => !tried.has(entry.channel));
  return isAutoResumeEnabled() ? ready : ready.filter((entry) => entry.failover === true);
}

/** The entry whose account may start soonest. */
function soonest(entries: ResumeEntry[], stagger: DispatchStagger): { entry: ResumeEntry; wait: number } | null {
  let best: { entry: ResumeEntry; wait: number } | null = null;
  for (const entry of entries) {
    const wait = stagger.waitFor(accountKey(entry));
    if (!best || wait < best.wait) best = { entry, wait };
  }
  return best;
}

/** Re-enter each conversation whose limit has cleared, then the held deliveries. Each entry stays
 *  queued until its own start, after its account's stagger gap; only turns that actually started
 *  count toward the gap. Called after provider clears and during startup reconciliation. */
export async function dispatchPendingResumes(adapter: PlatformAdapter, overrides: Partial<ResumeDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps(), ...overrides };
  // A person waits on these: they go first, and their channels are busy for the rest of the pass.
  const resent = await deps.resendHuman(adapter).catch((error) => {
    log.warn(`Re-sending held input failed: ${(error as Error).message}`);
    return new Set<string>();
  });
  const tried = new Set<string>(resent);
  let view = await readyView(deps);
  let dispatched = 0;
  let taken = 0;
  for (;;) {
    const next = soonest(readyEntries(deps, view, tried), deps.stagger);
    if (!next) break;
    if (next.wait > 0) {
      await deps.delay(next.wait); // Stagger starts, not completion.
      deps.stagger.served(accountKey(next.entry));
      view = await readyView(deps); // The wait let things change: read readiness again.
      continue;
    }
    tried.add(next.entry.channel);
    const outcome = await tryResumeEntry(next.entry, adapter, deps);
    if (outcome !== 'skipped') taken++;
    if (outcome === 'started') dispatched++;
  }
  if (taken > 0) log.info(`Resume complete — started ${dispatched}/${taken}`);
  if (taken > 0 || resent.size > 0) deps.announce();
  await dispatchDeferredDeliveries(adapter, {
    route: deps.route, delay: deps.delay, stagger: deps.stagger, skipChannels: tried,
  });
}

type EntryOutcome = 'skipped' | 'taken' | 'started';

async function tryResumeEntry(entry: ResumeEntry, adapter: PlatformAdapter, deps: ResumeDeps): Promise<EntryOutcome> {
  if (deps.channelBusy(entry.channel)) {
    log.info(`Resume skip (${entryKey(entry)}): channel already has a running execution`);
    return 'skipped';
  }
  if (!deps.take(entry)) return 'skipped';
  try {
    await resumeDirect(entry, adapter, deps); // Wait until the channel is marked busy.
  } catch (error) {
    deps.requeue(entry);
    log.error(`Resume failed (${entryKey(entry)}): ${(error as Error).message}`);
    return 'taken';
  }
  // A turn the admission held again (or that never opened) left the channel idle: no gap for it.
  if (!deps.channelBusy(entry.channel)) return 'taken';
  deps.stagger.started(accountKey(entry));
  return 'started';
}

async function resumeDirect(entry: ResumeEntry, adapter: PlatformAdapter, deps: ResumeDeps): Promise<void> {
  const notice = buildResumeReminder();
  log.info('Direct resume route attempt', { channel: entry.channel, sessionId: entry.trackSessionId,
    providerKey: entry.provider, failoverAuthorized: !!entry.failover, recordedAt: entry.recordedAt,
    waitedSeconds: Math.max(0, Math.floor((Date.now() - entry.recordedAt) / 1000)) });
  const release = entry.trackSessionId ? await deps.acquireSessionUse(entry.trackSessionId) : null;
  if (entry.trackSessionId && !release) {
    log.warn(`Resume skip (direct ${entry.channel}): session is missing or pending deletion`);
    return;
  }
  try {
    await deliverToSession({
      channel: entry.channel, text: notice, origin: 'resume',
      raw: { originalMessage: entry.userMessage },
      deliveryId: `resume:${entry.trackSessionId ?? entry.channel}:${entry.recordedAt}`,
      adapter, route: deps.route,
    });
  } finally {
    release?.();
  }
}

async function sessionAdmitted(entry: ResumeEntry): Promise<boolean> {
  try {
    const { target, selection } = await quotaTurnContext(entry.channel);
    if (entry.trackSessionId && target?.sessionId !== entry.trackSessionId) return false;
    return !turnQuotaPause(selection, 'automatic');
  } catch {
    return false;
  }
}

/** Blocked work stays in its registry; it is never taken just to be put back. */
async function heldChannels(deps: ResumeDeps, switchable: ReadonlySet<string>): Promise<Set<string>> {
  const held = new Set<string>();
  for (const entry of deps.pending()) {
    const disabled = !isAutoResumeEnabled() && !entry.failover && !switchable.has(entry.channel);
    const owned = entry.trackSessionId && await deferredDeliveries.hasWaiting(entry.trackSessionId);
    if (disabled || owned || deps.channelBusy(entry.channel) || !await deps.canStart(entry)) held.add(entry.channel);
  }
  return held;
}

/** Test helper: forget the in-flight pass. */
export function _resetResumeDispatchForTests(): void {
  running = null;
  dirty = false;
  announcing = false;
}
