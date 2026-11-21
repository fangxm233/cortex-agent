import { recentPathsRepo } from '@store/recent-paths-repo.js';
import type { MutateArgs, RecentPath, Result, UiServiceDeps } from '../types.js';

/** Record a picked path at the top of the shared recent list. */
export async function handleFsTouchRecent(
  deps: UiServiceDeps,
  args: MutateArgs<'fs.touchRecent'>,
): Promise<Result<RecentPath[]>> {
  const entry = { ...(args.device ? { device: args.device } : {}), path: args.path.trim(), kind: args.kind };
  return { ok: true, data: await (deps.recentPaths ?? recentPathsRepo).touch(entry) };
}
