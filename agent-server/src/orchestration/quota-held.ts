// The work a quota pause is holding, by session, and what a person can do with it: send it on now
// (it runs as their turn, past every quota pause and the stop) or drop it.
import { createLogger } from '@core/log.js';
import { runRegistry } from '@core/run-registry.js';
import { resolveRateLimitProvider } from '@domain/agents/provider-run-lifecycle.js';
import { routeName } from '@domain/connections/index.js';
import { pendingResumes, removeDirectResume, type ResumeEntry } from '@domain/costs/resume-registry.js';
import { resolveRunSelection } from '@domain/runs/config-resolver.js';
import { pendingInjectionRepo } from '@store/pending-injection-repo.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { deferredDeliveryRepo, type HeldDeliverySummary } from '@store/deferred-delivery-repo.js';
import { buildResumeReminder } from '@core/resume-reminder.js';
import { conduitQueues } from './conduit-queue.js';
import { deferredDeliveries, deferredOrigin, deferredPrompt } from './deferred-delivery.js';
import { quotaTurnContext } from './quota-turn-admission.js';
import { orchestrationBus } from './runtime.js';
import { deliverToSession } from './session-gateway.js';
import { dropSessionAutoResend, isQuotaHeld, sendSessionUnsentNow } from './quota-unsent-resend.js';
import { orchestrationAdapter } from './runtime.js';

const log = createLogger('quota-held');

export interface HeldSession {
  sessionId: string;
  channel: string;
  label: string | null;
  projectId: string | null;
  /** The account the session runs on, `provider::route`; null when it cannot be resolved. */
  key: string | null;
  /** Automatic reports and other held deliveries. */
  reports: number;
  /** Epoch milliseconds of the oldest held item; null with only a resume or unsent input. */
  oldestAt: number | null;
  origins: string[];
  /** An interrupted turn waiting to continue at the reset. */
  resume: boolean;
  /** A person's messages the hard latch kept unsent. */
  unsent: number;
}

export type HeldSendOutcome = 'started' | 'busy' | 'nothing';

function sessionOf(channel: string): string | null {
  return channel.startsWith('web:') ? channel.slice(4) : null;
}

function resumeSession(entry: ResumeEntry): string | null {
  return entry.trackSessionId ?? sessionOf(entry.channel);
}

type SessionFacts = Pick<HeldSession, 'label' | 'projectId' | 'key'>;

async function sessionFacts(sessionId: string, channel: string): Promise<SessionFacts> {
  const session = await sessionStore.getById(sessionId).catch(() => null);
  if (!session) return { label: null, projectId: null, key: null };
  const own = { label: session.label ?? null, projectId: session.projectId ?? null };
  try {
    const selection = resolveRunSelection({ channel, session });
    return { ...own, key: `${resolveRateLimitProvider(selection)}::${routeName(selection)}` };
  } catch {
    return { ...own, key: null };
  }
}

function emptyRow(sessionId: string, channel: string): Omit<HeldSession, keyof SessionFacts> {
  return { sessionId, channel, reports: 0, oldestAt: null, origins: [], resume: false, unsent: 0 };
}

function mergeRows(
  deliveries: HeldDeliverySummary[], resumes: ResumeEntry[], unsent: Array<{ sessionId: string; channel: string }>,
): Map<string, Omit<HeldSession, keyof SessionFacts>> {
  const rows = new Map<string, Omit<HeldSession, keyof SessionFacts>>();
  const row = (sessionId: string, channel: string) => rows.get(sessionId) ?? rows.set(sessionId, emptyRow(sessionId, channel)).get(sessionId)!;
  for (const item of deliveries) Object.assign(row(item.sessionId, item.channel), { reports: item.count, oldestAt: item.oldestAt, origins: item.origins });
  for (const entry of resumes) {
    const sessionId = resumeSession(entry);
    if (sessionId) row(sessionId, entry.channel).resume = true;
  }
  for (const item of unsent) row(item.sessionId, item.channel).unsent++;
  return rows;
}

export async function listHeldSessions(): Promise<HeldSession[]> {
  const unsent = (await pendingInjectionRepo.listAll()).filter((record) => !!record.unsentAt);
  const rows = mergeRows(await deferredDeliveryRepo.heldSummary(), pendingResumes(), unsent);
  const held: HeldSession[] = [];
  for (const row of rows.values()) held.push({ ...row, ...await sessionFacts(row.sessionId, row.channel) });
  return held.sort((a, b) => (a.oldestAt ?? Infinity) - (b.oldestAt ?? Infinity) || a.sessionId.localeCompare(b.sessionId));
}

function channelBusy(channel: string): boolean {
  return conduitQueues.has(channel) || runRegistry.getOwnByChannel(channel).length > 0;
}

function changed(): void {
  orchestrationBus()?.publish({ type: 'rate-limit.changed' });
}

async function sendDeferred(sessionId: string, channel: string): Promise<boolean> {
  const { target } = await quotaTurnContext(channel);
  if (!target) return false;
  const batch = await deferredDeliveries.claim(target, sessionId);
  if (!batch) return false;
  void deliverToSession({
    channel, text: deferredPrompt(batch), origin: deferredOrigin(batch), deliveryId: `deferred:${batch.id}`,
    deferredBatch: batch, raw: { quotaBypass: true },
  }).catch(async (error) => {
    await deferredDeliveries.repo.retryBatch(batch.id, batch.attemptId!, 'Hand-sent delivery failed before dispatch');
    log.warn(`Held delivery ${batch.id} not sent: ${String(error)}`);
  });
  return true;
}

function sendResume(entry: ResumeEntry): void {
  void deliverToSession({
    channel: entry.channel, text: buildResumeReminder(), origin: 'resume',
    raw: { originalMessage: entry.userMessage, quotaBypass: true },
    deliveryId: `resume:${entry.trackSessionId ?? entry.channel}:${entry.recordedAt}`,
  }).catch((error) => log.warn(`Hand-sent resume on ${entry.channel} failed: ${String(error)}`));
}

/** Send a session's held work on now, as the person's turn. The person's own held messages go
 *  first; then held deliveries (they carry the continuation); a queued resume goes when there are
 *  none of either, and is dropped either way. */
export async function sendHeldNow(sessionId: string): Promise<HeldSendOutcome> {
  const entry = pendingResumes().find((item) => resumeSession(item) === sessionId);
  const unsent = (await pendingInjectionRepo.listBySession(sessionId)).filter(isQuotaHeld);
  const channel = entry?.channel ?? (await deferredDeliveryRepo.heldSummary()).find((row) => row.sessionId === sessionId)?.channel
    ?? unsent[0]?.channel;
  if (!channel) return 'nothing';
  if (channelBusy(channel)) return 'busy';
  const adapter = orchestrationAdapter();
  const human = unsent.length > 0 && adapter ? await sendSessionUnsentNow(sessionId, adapter) : 0;
  if (entry) removeDirectResume(entry.channel);
  const sent = await sendDeferred(sessionId, channel);
  if (!sent && !human && entry) sendResume(entry);
  log.info(`Held work sent by hand: session=${sessionId}, unsent=${human}, deliveries=${sent}, resume=${!!entry}`);
  changed();
  return sent || human || entry ? 'started' : 'nothing';
}

/** Drop a session's held deliveries and its queued resume, and the chat-platform messages that
 *  would otherwise be sent again on their own. A web chat's unsent input stays in the chat. */
export async function discardHeld(sessionId: string): Promise<{ discarded: number; resumeCancelled: boolean }> {
  const discarded = await deferredDeliveryRepo.discardSession(sessionId)
    + await dropSessionAutoResend(sessionId, orchestrationAdapter());
  const entry = pendingResumes().find((item) => resumeSession(item) === sessionId);
  const resumeCancelled = entry ? removeDirectResume(entry.channel) : false;
  log.info(`Held work discarded: session=${sessionId}, items=${discarded}, resume=${resumeCancelled}`);
  changed();
  return { discarded, resumeCancelled };
}
