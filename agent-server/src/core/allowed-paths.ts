// The `[Authorized Paths]` prompt block: which paths outside its workspace a clean session or a
// subagent may use. The list is the user's authorization; the agent only reads it.

import type { AllowedPath } from './types/allowed-path.js';

export type { AllowedPath } from './types/allowed-path.js';

/** How a path is written to the agent and in the UI: `<device>:<path>` off the server host. */
export function allowedPathLabel(entry: Pick<AllowedPath, 'device' | 'path'>): string {
  return entry.device ? `${entry.device}:${entry.path}` : entry.path;
}

export function sameAllowedTarget(a: Pick<AllowedPath, 'device' | 'path'>, b: Pick<AllowedPath, 'device' | 'path'>): boolean {
  return (a.device || null) === (b.device || null) && a.path === b.path;
}

function accessNote(entry: AllowedPath): string {
  const access = entry.write ? 'read, write' : 'read only';
  return entry.device ? `${access}; on device ${entry.device}, use the remote_* tools` : access;
}

/** The block that tells the agent its current list; an empty list says so explicitly. */
export function authorizedPathsBlock(list: readonly AllowedPath[]): string {
  const lines = list.length > 0
    ? list.map((entry) => `- ${allowedPathLabel(entry)} (${accessNote(entry)})`)
    : ['- (none)'];
  return ['[Authorized Paths]', ...lines].join('\n');
}

/** A stable serialization of the list, for the delivery marker; null for an empty list. */
export function allowedPathsKey(list: readonly AllowedPath[]): string | null {
  if (list.length === 0) return null;
  return JSON.stringify(list.map((entry) => [entry.device ?? null, entry.path, entry.write]));
}

/**
 * The list a turn owes the agent, or null when nothing is owed. A fresh conversation gets a
 * non-empty list; a running one gets the list whenever it differs from the one already delivered
 * (`deliveredKey`), including once when it has become empty.
 */
export function allowedPathsToDeliver(
  list: readonly AllowedPath[],
  deliveredKey: string | null | undefined,
  isFreshSession: boolean,
): AllowedPath[] | null {
  if (isFreshSession) return list.length > 0 ? [...list] : null;
  return allowedPathsKey(list) === (deliveredKey ?? null) ? null : [...list];
}

/** `base` first, then the entries of `extra` it does not already name. A path in both keeps the
 *  access `base` grants: the base is what the user authorized. */
export function mergeAllowedPaths(base: readonly AllowedPath[], extra: readonly AllowedPath[]): AllowedPath[] {
  const merged = [...base];
  for (const entry of extra) {
    if (!merged.some((known) => sameAllowedTarget(known, entry))) merged.push(entry);
  }
  return merged;
}
