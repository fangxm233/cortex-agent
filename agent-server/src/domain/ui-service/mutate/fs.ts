import type { MutateArgs, RecentPath, Result, UiServiceDeps } from '../types.js';

export async function handleFsTouchRecent(
  _deps: UiServiceDeps,
  _args: MutateArgs<'fs.touchRecent'>,
): Promise<Result<RecentPath[]>> {
  return { ok: false, code: 'not-available', message: 'fs.touchRecent is not implemented yet' };
}
