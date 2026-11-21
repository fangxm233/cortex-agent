import { t } from '@core/i18n.js';
import { cleanWorkspaceOf } from '@core/workspace.js';
import { pathFailure, settleAllowedPaths } from '../fs-paths.js';
import type { MutateArgs, Result, SessionsSetAllowedPathsReturn, UiServiceDeps } from '../types.js';

/** Replace a clean session's authorized paths; the agent gets the new list on its next turn. */
export async function handleSetAllowedPaths(
  deps: UiServiceDeps,
  args: MutateArgs<'sessions.setAllowedPaths'>,
): Promise<Result<SessionsSetAllowedPathsReturn>> {
  const notFound = { ok: false as const, code: 'not-found', message: t('ui.session.notFound', { id: args.sessionId }) };
  const session = await deps.sessionStore.getById(args.sessionId);
  if (!session) return notFound;
  if (cleanWorkspaceOf(session) === null) return { ok: false, code: 'invalid-args', message: t('ui.session.notClean') };
  try {
    const allowedPaths = await settleAllowedPaths(deps, args.allowedPaths, session.allowedPaths ?? []);
    if (!await deps.sessionStore.setAllowedPaths(args.sessionId, allowedPaths)) return notFound;
    return { ok: true, data: { sessionId: args.sessionId, allowedPaths } };
  } catch (error) {
    return pathFailure(error);
  }
}
