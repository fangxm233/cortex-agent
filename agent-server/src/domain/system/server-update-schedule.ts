import type { Logger } from '@core/log.js';
import type { SystemUpdateCheckResult } from './server-update-coordinator.js';

const BOOT_DELAY_MS = 60_000;
const DAILY_MS = 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 10 * 60 * 1000;
const RETRIES = 2;
/** A timer that comes due while the machine sleeps fires the moment it wakes, before the network
 *  is back; one firing this late waits `SETTLE_MS` more instead of checking straight away. */
const LATE_MS = 30_000;
const SETTLE_MS = 60_000;

export interface ServerUpdateScheduleDeps {
  check: () => Promise<SystemUpdateCheckResult>;
  /** Only the last failure of a cycle is `error`, which feeds the telemetry error digest. */
  log: Pick<Logger, 'warn' | 'error'>;
}

/** Server auto-update checks (DR-0013): one a minute after boot, then one a day. A failed check is
 *  retried twice, ten minutes apart. Timers are unref'd, so they never hold the process open. */
export function startServerUpdateSchedule(deps: ServerUpdateScheduleDeps): { stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const schedule = (delayMs: number, run: () => Promise<void>): void => {
    if (stopped) return;
    const dueAt = Date.now() + delayMs;
    timer = setTimeout(() => {
      if (Date.now() - dueAt > LATE_MS) return schedule(SETTLE_MS, run);
      void run().catch((error) => deps.log.error(`Server auto-update check threw: ${(error as Error).message}`));
    }, delayMs);
    timer.unref?.();
  };

  const cycle = async (attempt = 0): Promise<void> => {
    const result = await deps.check();
    if (result.status !== 'error') return schedule(DAILY_MS, cycle);
    const failure = result.failure ?? result.reason;
    // The failure lines carry only the failure class; npm's words stay in this local warning.
    if (result.detail) deps.log.warn(`Server auto-update check detail: ${result.detail}`);
    if (attempt < RETRIES) {
      deps.log.warn(`Server auto-update check failed: ${failure}; retrying in 10 min`);
      return schedule(RETRY_DELAY_MS, () => cycle(attempt + 1));
    }
    deps.log.error(`Server auto-update check failed: ${failure}`);
    schedule(DAILY_MS, cycle);
  };

  schedule(BOOT_DELAY_MS, cycle);
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
