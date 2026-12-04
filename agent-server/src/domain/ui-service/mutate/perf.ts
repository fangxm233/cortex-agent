import { createLogger } from '@core/log.js';
import type { MutateArgs, Result, UiCallContext, UiServiceDeps } from '../types.js';

const log = createLogger('ui-perf');

/** From here an open is logged as a warning: long enough for the reader to notice the wait. */
const SLOW_OPEN_MS = 1500;

function ms(value: number | undefined): string {
  return value === undefined ? '-' : `${Math.round(value)}ms`;
}

/** One line per opened session, so a slow open can be found and taken apart afterwards. */
export async function handlePerfSessionOpen(
  _deps: UiServiceDeps,
  args: MutateArgs<'perf.sessionOpen'>,
  ctx: UiCallContext,
): Promise<Result<{ ok: true }>> {
  const line = `session-open ${ms(args.totalMs)} session=${args.sessionId.slice(0, 8)} client=${ctx.client ?? 'unknown'}`
    + ` cached=${args.cached} transcript=${ms(args.transcriptMs)} rows=${args.rows} longtask=${ms(args.longTaskMs)}`;
  if (args.totalMs >= SLOW_OPEN_MS) log.warn(line);
  else log.info(line);
  return { ok: true, data: { ok: true } };
}
