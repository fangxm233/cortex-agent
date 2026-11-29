//
// Worker → lead traffic in team mode. Delivery and waking are kept apart: nothing a worker says is
// lost, but only what needs the lead wakes it.
//
// - A REPORT is what the worker sends with `report_to_lead`, at any point of a turn: delivered to
//   the lead at once, folding into a running lead turn or waking an idle one.
// - A turn's final reply is not a report. It wakes the lead only when nothing else will: the turn
//   failed or was stopped, or it ended without a report and left the worker settled (nothing
//   running, no waitpoint or monitor to wake it again). Otherwise it becomes a `worker-progress` row
//   in the lead's chat and an unread item in the lead's inbox, which the lead is given the next time
//   it hears anything (team-inbox.ts) — unless the turn already reported, in which case the reply
//   stays in the worker's own chat.
//
// Delivered reports carry the lead's unread routine updates as a trailing section. Nothing here runs
// while team mode is off or once the lead is gone.
//
// A report must survive a daemon restart. The handoff keeps the process busy from the moment the
// worker's turn ends until the lead has the report admitted, so a restart waiting for idle cannot
// land in between; and a report refused because a restart is already pending is written to the
// outbox and delivered once the server is back (or once the hold lifts without a restart).

import { randomUUID } from 'node:crypto';
import type { EventBus } from '@events/index.js';
import { createLogger } from '@core/log.js';
import { shortSessionId } from '@core/short-session-id.js';
import { getSettings } from '@core/settings.js';
import { sessionHolds } from '@core/session-holds.js';
import type { TeamWorkerRef } from '@core/team-action.js';
import type { Session } from '@store/session-registry-repo.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import { teamInboxRepo, type TeamInboxRepo } from '@store/team-inbox-repo.js';
import { teamOutboxRepo, type TeamOutboxEntry, type TeamOutboxRepo } from '@store/team-outbox-repo.js';
import { trackPendingTask } from './busy-tracker.js';
import { deliverToSession, type DeliverToSessionOptions } from './session-gateway.js';
import { publishSessionMessage } from './session-events.js';
import { orchestrationAdapter } from './runtime.js';
import { HOLD_OWNER_BG_CONTINUATION } from './turn/background-hold.js';
import { inboxLine, takeUnreadDigest, withDigest } from './team-inbox.js';
import {
  clearDispatch, describeWorker, markUserTouched, recordWorkerReport, statusLabel, takeTurnReported,
  type WorkerReport, type WorkerReportKind, type WorkerTurnStatus, type WorkerView,
} from './team-state.js';

const log = createLogger('team-delivery');

/** Reports past this are cut; the full text stays available through `worker_list(worker)`. */
export const REPORT_MAX_CHARS = 16_000;

/** How often a report held back by a pending restart is retried, in case the restart never comes
 *  (an aborted rebuild lifts the hold and leaves this process running). */
const OUTBOX_RETRY_MS = 30_000;

export interface TeamDeliveryDeps {
  enabled: () => boolean;
  getSession: (id: string) => Promise<Session | null>;
  /** Admission or durable quota handoff, NOT model consumption. Refusals throw or call the hold hook. */
  deliver: (opts: Pick<DeliverToSessionOptions, 'channel' | 'text' | 'origin' | 'onRebuildHold' | 'deliveryId'>) => Promise<void>;
  /** `running` overrides the live busy test (see `describeWorker`). */
  describe: (worker: Session, running?: boolean) => Promise<WorkerView>;
  now: () => number;
  /** Busy bracket (`trackPendingTask`): a deferred restart waits while it is held. */
  track: (delta: number) => void;
  outbox: Pick<TeamOutboxRepo, 'add' | 'remove' | 'list'>;
  /** Retry the outbox later; production arms one timer. */
  scheduleRetry: () => void;
  /** Whether the worker called `report_to_lead` during the turn of this run; consumes the note. */
  takeTurnReported: (workerId: string, executionId: string | null) => boolean;
  /** Background work (a backgrounded agent) still running for the worker after its turn. */
  backgroundWork: (workerId: string) => boolean;
  inbox: Pick<TeamInboxRepo, 'add' | 'take' | 'restore'>;
  /** Record a worker's routine reply in its lead's history and publish it to the lead's chat. */
  recordProgress: (lead: Session, row: { text: string; worker: TeamWorkerRef; ts: string }) => Promise<void>;
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;

async function recordProgressRow(lead: Session, row: { text: string; worker: TeamWorkerRef; ts: string }): Promise<void> {
  await conversationHistory.appendWorkerProgress(lead.sessionId, row);
  publishSessionMessage({
    sessionId: lead.sessionId, channel: lead.channel, role: 'worker-progress',
    text: row.text, worker: row.worker, ts: row.ts,
  });
}

const defaultDeps: TeamDeliveryDeps = {
  enabled: () => getSettings().teamEnabled,
  getSession: (id) => sessionStore.getById(id),
  deliver: async (opts) => {
    if (!orchestrationAdapter()) throw new Error('no adapter; team delivery stays pending');
    await deliverToSession(opts);
  },
  describe: (worker, running) => describeWorker(worker, undefined, { running }),
  now: () => Date.now(),
  track: (delta) => trackPendingTask(delta),
  outbox: teamOutboxRepo,
  scheduleRetry: () => {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushTeamOutbox().catch((error) => log.warn(`team outbox retry failed: ${(error as Error).message}`));
    }, OUTBOX_RETRY_MS);
    retryTimer.unref?.();
  },
  takeTurnReported: (workerId, executionId) => takeTurnReported(workerId, executionId),
  backgroundWork: (workerId) => sessionHolds.hasHoldHandles(workerId, HOLD_OWNER_BG_CONTINUATION),
  inbox: teamInboxRepo,
  recordProgress: recordProgressRow,
};

/** Hold the process busy until `work` settles; the +1 is taken before `work` starts. */
async function busyWhile<T>(deps: TeamDeliveryDeps, work: () => Promise<T>): Promise<T> {
  deps.track(+1);
  try {
    return await work();
  } finally {
    deps.track(-1);
  }
}

/** The worker and its lead, or null when this session is not a worker the lead can still hear. */
async function workerAndLead(
  sessionId: string, deps: TeamDeliveryDeps,
): Promise<{ worker: Session; lead: Session } | null> {
  if (!deps.enabled()) return null;
  const worker = await deps.getSession(sessionId);
  if (!worker?.teamLeadId) return null;
  const lead = await deps.getSession(worker.teamLeadId);
  return lead ? { worker, lead } : null;
}

/** The status line every report and notice carries: a message injected into a running lead turn
 *  skips prompt assembly, so the roster line has to travel with it. */
function statusLine(view: WorkerView): string {
  return `status ${statusLabel(view)}`;
}

function cap(text: string, max: number, note: string): string {
  return text.length > max ? `${text.slice(0, max)}\n\n[${note}]` : text;
}

export function buildWorkerReport(name: string, status: WorkerReportKind, view: WorkerView, finalOutput: string): string {
  const body = finalOutput.trim()
    ? cap(finalOutput, REPORT_MAX_CHARS, `Truncated. Call worker_list("${name}") for the full report.`)
    : status === 'stopped' ? '(stopped before a final reply)' : '(no final reply)';
  return `[Worker ${name} · ${status}]\n${statusLine(view)}\n\n${body}`;
}

/** The existing outbox retains the report until admission/durable handoff, not model consumption. */
async function deliverReport(
  worker: Session, lead: Session, report: TeamOutboxEntry, deps: TeamDeliveryDeps, running?: boolean,
): Promise<boolean> {
  const view = await deps.describe(worker, running);
  const digest = await takeUnreadDigest(lead.sessionId, deps.inbox, deps.now());
  let admitted = false;
  let held = false;
  try {
    await deps.deliver({
      channel: lead.channel, origin: 'worker-result', deliveryId: `worker-result:${report.id}`,
      text: withDigest(buildWorkerReport(worker.workerName ?? shortSessionId(worker.sessionId), report.status, view, report.text), digest.text),
      onRebuildHold: () => { held = true; },
    });
    admitted = !held;
    return admitted;
  } finally {
    if (!admitted) await digest.restore();
  }
}

/** `running` as `describe` takes it; `id` keys the outbox entry and the delivery. True once admitted. */
async function deliverOrKeep(
  worker: Session, lead: Session, report: WorkerReport, deps: TeamDeliveryDeps, keyed: { id: string; running?: boolean },
): Promise<boolean> {
  const entry = { ...report, leadId: lead.sessionId, workerId: worker.sessionId, id: keyed.id };
  await deps.outbox.add(entry);
  let admitted = false;
  try {
    admitted = await deliverReport(worker, lead, entry, deps, keyed.running);
    if (admitted) await deps.outbox.remove([entry.id]);
    return admitted;
  } finally {
    if (!admitted) deps.scheduleRetry();
  }
}

/** A routine reply: a progress row in the lead's chat and an unread item in its inbox. No wake. */
async function recordRoutine(worker: Session, lead: Session, report: WorkerReport, deps: TeamDeliveryDeps): Promise<void> {
  const text = report.text.trim();
  if (!text) return;
  const name = worker.workerName ?? shortSessionId(worker.sessionId);
  await deps.recordProgress(lead, {
    text: cap(text, REPORT_MAX_CHARS, 'Truncated.'),
    worker: { name, sessionId: worker.sessionId },
    ts: new Date(report.at).toISOString(),
  });
  await deps.inbox.add(lead.sessionId, { workerId: worker.sessionId, name }, { at: report.at, text: inboxLine(text) });
}

type TurnEnd = { sessionId: string; status: WorkerTurnStatus; finalOutput: string; trigger: string; executionId?: string | null };

/** Settled: nothing will wake the worker again, so a reply left unreported would strand the lead. */
async function isSettled(worker: Session, deps: TeamDeliveryDeps): Promise<boolean> {
  const view = await deps.describe(worker, deps.backgroundWork(worker.sessionId));
  return view.status === 'idle' || view.status === 'error';
}

/** What becomes of a lead-facing turn's final reply: a report that wakes the lead, a routine update, or nothing. */
async function finalReplyRoute(
  worker: Session, event: TurnEnd, reported: boolean, deps: TeamDeliveryDeps,
): Promise<'report' | 'routine' | 'none'> {
  if (event.status !== 'completed') return 'report';
  if (reported) return 'none';
  return await isSettled(worker, deps) ? 'report' : 'routine';
}

async function routeFinalReply(worker: Session, lead: Session, event: TurnEnd, reported: boolean, deps: TeamDeliveryDeps): Promise<void> {
  const route = await finalReplyRoute(worker, event, reported, deps);
  if (route === 'none') return;
  const report: WorkerReport = { status: event.status, text: event.finalOutput, at: deps.now() };
  recordWorkerReport(worker.sessionId, report);
  if (route === 'routine') return recordRoutine(worker, lead, report, deps);
  // Legacy completions without an execution id get a persisted nonce, never a timestamp-only key.
  const id = `${worker.sessionId}:execution:${event.executionId ?? randomUUID()}:report:${event.status}`;
  // The ending turn still counts as running here; only backgrounded work outlives it.
  await deliverOrKeep(worker, lead, report, deps, { id, running: deps.backgroundWork(worker.sessionId) });
}

/**
 * Handle a finished worker turn. Called synchronously from the turn's ending, before the turn
 * releases its own busy count, so the bracket taken here leaves no idle moment between the worker's
 * turn and the lead's admission for a deferred restart to land in.
 */
export function onWorkerTurnCompleted(event: TurnEnd, deps: TeamDeliveryDeps = defaultDeps): Promise<void> {
  if (!deps.enabled()) return Promise.resolve();
  return busyWhile(deps, async () => {
    const pair = await workerAndLead(event.sessionId, deps);
    if (!pair) return;
    clearDispatch(pair.worker.sessionId);
    const reported = deps.takeTurnReported(pair.worker.sessionId, event.executionId ?? null);
    // A turn the user started by typing in the worker's own chat is theirs, not the lead's: its
    // reply is not passed on (a report the worker chose to send already was), only flagged.
    if (event.trigger === 'web-user') {
      markUserTouched(pair.worker.sessionId);
      return;
    }
    await routeFinalReply(pair.worker, pair.lead, event, reported, deps);
  });
}

export type WorkerReportOutcome = 'delivered' | 'kept' | 'no-lead';

/**
 * A report the worker sent with `report_to_lead`, mid-turn or as its last act. Delivered at once;
 * one a pending restart refuses, or whose handoff fails, is kept in the outbox and delivered later.
 */
export function deliverWorkerReport(
  workerId: string, text: string, deps: TeamDeliveryDeps = defaultDeps,
): Promise<WorkerReportOutcome> {
  if (!deps.enabled()) return Promise.resolve('no-lead');
  return busyWhile(deps, async () => {
    const pair = await workerAndLead(workerId, deps);
    if (!pair) return 'no-lead';
    const report: WorkerReport = { status: 'report', text, at: deps.now() };
    recordWorkerReport(workerId, report);
    try {
      const admitted = await deliverOrKeep(pair.worker, pair.lead, report, deps, { id: `${workerId}:report:${randomUUID()}` });
      return admitted ? 'delivered' : 'kept';
    } catch (error) {
      log.warn(`worker report for ${workerId} kept for retry: ${(error as Error).message}`);
      return 'kept';
    }
  });
}

let flushing: Promise<number> | null = null;

/**
 * Deliver the reports a restart kept from their leads, oldest first. Run at boot and retried while
 * a hold keeps refusing them; an entry leaves the outbox only once its lead has it admitted. Reports
 * whose worker or lead is gone, or that arrive with team mode off, are dropped. Returns how many
 * were delivered.
 */
export function flushTeamOutbox(deps: TeamDeliveryDeps = defaultDeps): Promise<number> {
  flushing ??= runOutboxFlush(deps).finally(() => { flushing = null; });
  return flushing;
}

async function runOutboxFlush(deps: TeamDeliveryDeps): Promise<number> {
  const entries = await deps.outbox.list();
  if (entries.length === 0) return 0;
  if (!deps.enabled()) {
    await deps.outbox.remove(entries.map(e => e.id));
    log.info(`dropped ${entries.length} kept worker report(s): team mode is off`);
    return 0;
  }
  return busyWhile(deps, async () => {
    let delivered = 0;
    for (const entry of entries) {
      const pair = await workerAndLead(entry.workerId, deps);
      if (!pair || pair.lead.sessionId !== entry.leadId) {
        await deps.outbox.remove([entry.id]);
        continue;
      }
      // worker_list shows the report the lead is about to read, not one recovered from the transcript.
      recordWorkerReport(entry.workerId, { status: entry.status, text: entry.text, at: entry.at });
      const admitted = await retryReport(pair.worker, pair.lead, entry, deps);
      if (!admitted) {
        deps.scheduleRetry();
        break;
      }
      await deps.outbox.remove([entry.id]);
      delivered += 1;
    }
    return delivered;
  });
}

async function retryReport(worker: Session, lead: Session, entry: TeamOutboxEntry, deps: TeamDeliveryDeps): Promise<boolean> {
  try {
    return await deliverReport(worker, lead, entry, deps);
  } catch (error) {
    deps.scheduleRetry();
    throw error;
  }
}

/** Install the report subscriber. Called once at boot. The bus calls it synchronously from the
 *  turn's ending, which is what lets the busy bracket close the gap before the turn's own release. */
export function installTeamDelivery(bus: EventBus, deps: TeamDeliveryDeps = defaultDeps): void {
  bus.subscribe('session.turn.completed', (event) => {
    void onWorkerTurnCompleted(event, deps).catch((error) => {
      log.warn(`worker report for ${event.sessionId} failed: ${(error as Error).message}`);
    });
  });
}
