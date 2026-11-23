import type { MonitorsStopReturn, MutateArgs, Result, UiServiceDeps } from '../types.js';

export async function handleStopMonitor(
  deps: UiServiceDeps,
  args: MutateArgs<'monitors.stop'>,
): Promise<Result<MonitorsStopReturn>> {
  if (!deps.monitorRegistry) return { ok: true, data: { stopped: false } };
  try {
    return { ok: true, data: { stopped: await deps.monitorRegistry.stop(args.monitorId) } };
  } catch (err: any) {
    return { ok: false, code: 'internal', message: err?.message || String(err) };
  }
}
