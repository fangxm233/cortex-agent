import type { FsListing, QueryParams, RecentPath, UiServiceDeps } from '../types.js';

export async function handleFsList(_deps: UiServiceDeps, _params: QueryParams<'fs.list'>): Promise<FsListing> {
  throw new Error('fs.list is not implemented yet');
}

export async function handleFsRecent(_deps: UiServiceDeps, _params: QueryParams<'fs.recent'>): Promise<RecentPath[]> {
  throw new Error('fs.recent is not implemented yet');
}
