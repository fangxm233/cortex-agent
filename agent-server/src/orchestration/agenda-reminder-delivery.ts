// Where a fired agenda reminder goes besides the bus (whose `agenda.reminder` the web and Android
// clients turn into toasts and notifications): the admin's IM direct message when enabled, and a
// wake turn for the session an item names. The IM post is deliberately not a `system.notice`, so
// web clients do not show the reminder twice.

import { createLogger } from '@core/log.js';
import type { AgendaDatedItem, AgendaReminderFired, AgendaSettings } from '@core/types/agenda.js';
import type { EventBus } from '@events/index.js';
import { agendaRepo } from '@domain/agenda/agenda-service.js';
import { reminderText } from '@domain/agenda/agenda-text.js';
import { createReminderEngine, type DeliverReminder, type ReminderEngine } from '@domain/agenda/reminder-engine.js';
import { durablePost, getOutboundQueue } from '@store/outbound-queue.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { orchestrationAdapter } from './runtime.js';
import { deliverWakeTurn } from './waitpoint-notifier.js';

const log = createLogger('agenda-delivery');

export interface AgendaDeliveryDeps {
  /** The admin direct message (`system-notice` destination). */
  postAdmin: (text: string) => Promise<void>;
  channelFor: (sessionId: string) => Promise<string | null>;
  /** Admission or durable quota handoff of a `reminder` wake turn. */
  wake: (channel: string, text: string, deliveryId: string) => Promise<void>;
}

async function postAdmin(text: string): Promise<void> {
  const adapter = orchestrationAdapter();
  if (!adapter) return;
  const destination = { type: 'system-notice' } as const;
  const queue = getOutboundQueue();
  if (queue) await durablePost(queue, adapter, destination, { text });
  else await adapter.postMessage(destination, { text });
}

export const productionAgendaDeliveryDeps: AgendaDeliveryDeps = {
  postAdmin,
  channelFor: async (sessionId) => (await sessionStore.getById(sessionId))?.channel ?? null,
  wake: (channel, text, deliveryId) => deliverWakeTurn(channel, text, 'agenda', undefined, 'reminder', deliveryId),
};

async function wakeSession(fired: AgendaReminderFired, sessionId: string, text: string, deps: AgendaDeliveryDeps): Promise<void> {
  const channel = await deps.channelFor(sessionId);
  if (!channel) {
    log.info(`${fired.id}: wake session ${sessionId} no longer exists; skipped`);
    return;
  }
  await deps.wake(channel, text, `agenda:${fired.id}`);
}

export function createAgendaReminderDelivery(deps: AgendaDeliveryDeps = productionAgendaDeliveryDeps): DeliverReminder {
  return async (fired: AgendaReminderFired, item: AgendaDatedItem, settings: AgendaSettings) => {
    const text = reminderText(fired, settings.defaultTimezone);
    const jobs: Array<Promise<void>> = [];
    if (settings.imReminders) jobs.push(deps.postAdmin(text));
    if (item.wake) jobs.push(wakeSession(fired, item.wake.sessionId, text, deps));
    for (const result of await Promise.allSettled(jobs)) {
      if (result.status === 'rejected') log.error(`${fired.id}: ${(result.reason as Error)?.message ?? result.reason}`);
    }
  };
}

let engine: ReminderEngine | null = null;

/** Boot: start the reminder clock on the shared bus. */
export function startAgendaReminders(bus: EventBus): void {
  engine = createReminderEngine({
    repo: agendaRepo,
    now: () => Date.now(),
    publish: (event) => bus.publish(event),
    deliver: createAgendaReminderDelivery(),
    subscribe: (onChange) => {
      const sub = bus.subscribe('agenda.changed', () => onChange());
      return () => sub.unsubscribe();
    },
  });
  engine.start();
}

export function stopAgendaReminders(): void {
  engine?.stop();
  engine = null;
}
