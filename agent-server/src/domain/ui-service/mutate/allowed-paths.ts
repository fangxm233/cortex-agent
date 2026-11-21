import type { MutateArgs, Result, SessionsSetAllowedPathsReturn, UiServiceDeps } from '../types.js';

export async function handleSetAllowedPaths(
  _deps: UiServiceDeps,
  _args: MutateArgs<'sessions.setAllowedPaths'>,
): Promise<Result<SessionsSetAllowedPathsReturn>> {
  return { ok: false, code: 'not-available', message: 'sessions.setAllowedPaths is not implemented yet' };
}
