import { recentPathsRepo } from '@store/recent-paths-repo.js';
import { listPath } from '../fs-paths.js';
import type { FsListing, QueryParams, RecentPath, UiServiceDeps } from '../types.js';

/** One directory on the server host or a connected device; failures carry a ui-service code. */
export async function handleFsList(deps: UiServiceDeps, params: QueryParams<'fs.list'>): Promise<FsListing> {
  return listPath(deps, params);
}

/** The picker's recent list, most recent first. */
export async function handleFsRecent(deps: UiServiceDeps, _params: QueryParams<'fs.recent'>): Promise<RecentPath[]> {
  return (deps.recentPaths ?? recentPathsRepo).list();
}
