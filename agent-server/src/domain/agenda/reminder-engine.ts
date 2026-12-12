// The reminder clock. One timer, never longer than a minute: each fire re-plans against the wall
// clock, so sleep, clock jumps and far-off items need no special handling, and any agenda change
// re-arms it at once. Bookkeeping is on disk, so a restart neither repeats nor loses a reminder
// (one whose time passed more than CATCH_UP_MS ago during downtime is skipped, not replayed).

import { createLogger } from '@core/log.js';
import type { AgendaDatedItem, AgendaReminderFired, AgendaSettings } from '@core/types/agenda.js';
import type { CortexEventInput } from '@events/index.js';
import type { AgendaRepo } from '@store/agenda-repo.js';
import { applyPlan, planReminders, type FiredReminder } from './reminder-plan.js';

const log = createLogger('agenda-reminders');

export const MAX_DELAY_MS = 60_000;
const MIN_DELAY_MS = 250;

/** Hands one sent reminder to its channels (IM, agent wake). Throws are logged, never retried. */
export type DeliverReminder = (fired: AgendaReminderFired, item: AgendaDatedItem, settings: AgendaSettings) => Promise<void>;

export interface ReminderEngineDeps {
  repo: Pick<AgendaRepo, 'read' | 'mutate'>;
  now: () => number;
  publish: (event: CortexEventInput) => void;
  deliver: DeliverReminder;
  /** Call `onChange` on every agenda change; returns the unsubscribe. */
  subscribe: (onChange: () => void) => () => void;
}

export interface ReminderEngine {
  start(): void;
  stop(): void;
  /** Run one pass now; resolves when its reminders are handed off. */
  runPass(): Promise<void>;
}

export function createReminderEngine(deps: ReminderEngineDeps): ReminderEngine {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let rerun = false;
  let active = false;
  let unsubscribe: (() => void) | null = null;

  function arm(delay: number): void {
    if (!active) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void tick(); }, delay);
    timer.unref?.();
  }

  async function handOff(fired: FiredReminder[], settings: AgendaSettings): Promise<void> {
    for (const { fired: record, item } of fired) {
      deps.publish({ type: 'agenda.reminder', ...record });
      await deps.deliver(record, item, settings).catch((e) => log.error(`deliver ${record.id}: ${(e as Error).message}`));
    }
  }

  /** Plan on the cached file; write only when bookkeeping changed, re-planning under the write lock. */
  async function commit(now: number) {
    const data = await deps.repo.read();
    const plan = planReminders(data.items, now);
    if (plan.states.size === 0 && plan.fired.length === 0) return { ...plan, settings: data.settings };
    return deps.repo.mutate((cur) => {
      const fresh = planReminders(cur.items, now);
      applyPlan(cur, fresh);
      return { next: cur, result: { ...fresh, settings: cur.settings } };
    });
  }

  async function runPass(): Promise<void> {
    const now = deps.now();
    const result = await commit(now);
    await handOff(result.fired, result.settings);
    const wait = result.nextDueAt === null ? MAX_DELAY_MS : result.nextDueAt - now;
    arm(Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, wait)));
  }

  async function tick(): Promise<void> {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      await runPass();
    } catch (e) {
      log.error(`pass failed: ${(e as Error).message}`);
      arm(MAX_DELAY_MS);
    } finally {
      running = false;
    }
    if (rerun) {
      rerun = false;
      void tick();
    }
  }

  return {
    start() {
      active = true;
      unsubscribe = deps.subscribe(() => arm(0));
      void tick();
    },
    stop() {
      active = false;
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    runPass,
  };
}
