// Path browsing and authorized-path checks for the path picker: the server host is listed in
// process, a connected device through its client. Every failure carries a ui-service error code.

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { t } from '@core/i18n.js';
import { listLocalDirectory, pathError, resolveServerPath } from '@core/dir-list.js';
import { sameAllowedTarget } from '@core/allowed-paths.js';
import type { AllowedPath, FsListing, Result, UiServiceDeps } from './types.js';

type ListRequest = { device?: string; path: string; showHidden?: boolean };

/** One directory on the server host (no `device`) or on a connected device. */
export async function listPath(deps: UiServiceDeps, request: ListRequest): Promise<FsListing> {
  const showHidden = request.showHidden === true;
  if (!request.device) return listLocalDirectory(request.path, { showHidden });
  const listing = await deps.clientRegistry.listDirectory(request.device, { path: request.path, showHidden });
  return { device: request.device, ...listing };
}

/** Codes a path failure may carry through to the UI; anything else is an internal failure. */
const PATH_CODES = new Set(['not-found', 'invalid-args', 'not-available']);

export function pathFailure(error: unknown): Result<never> {
  const code = (error as { code?: unknown })?.code;
  return {
    ok: false,
    code: typeof code === 'string' && PATH_CODES.has(code) ? code : 'internal',
    message: error instanceof Error ? error.message : String(error),
  };
}

function missing(input: string): Error {
  return pathError('not-found', t('ui.fs.pathMissing', { path: input }));
}

async function resolveLocal(input: string): Promise<string> {
  const resolved = resolveServerPath(input);
  try {
    await fsp.stat(resolved);
  } catch {
    throw missing(input);
  }
  return resolved;
}

function devicePathFlavor(deps: UiServiceDeps, device: string): typeof path.posix {
  const platform = deps.clientRegistry.getOnlineDevices().find(d => d.device === device)?.platform;
  return platform === 'win32' ? path.win32 : path.posix;
}

/** A device path made absolute (`~` expanded by the device) once its parent lists it. A path
 *  that is its own parent (`/`, `C:\`) or `~` is listed directly. */
async function resolveRemote(deps: UiServiceDeps, device: string, input: string): Promise<string> {
  const p = devicePathFlavor(deps, device);
  const raw = input.trim();
  const parent = p.dirname(raw);
  const name = p.basename(raw);
  const listSelf = async () => (await listPath(deps, { device, path: raw })).path;
  if (raw === '~' || parent === raw || !name) return listSelf();
  const listing = await listPath(deps, { device, path: parent, showHidden: true }).catch((error) => {
    throw (error as { code?: string }).code === 'not-found' ? missing(input) : error;
  });
  if (listing.entries.some(entry => entry.name === name)) return p.join(listing.path, name);
  // A capped listing may simply not reach the name; the path itself still answers for a folder.
  if (listing.truncated) return listSelf().catch(() => { throw missing(input); });
  throw missing(input);
}

async function resolveAllowedPath(deps: UiServiceDeps, entry: AllowedPath): Promise<AllowedPath> {
  const resolved = entry.device ? await resolveRemote(deps, entry.device, entry.path) : await resolveLocal(entry.path);
  return { ...(entry.device ? { device: entry.device } : {}), path: resolved, write: entry.write };
}

/**
 * The list as it will be stored: each path absolute and known to exist, duplicates dropped. A
 * path already in `current` is kept as is — only additions are checked, so a folder that has
 * since disappeared can still be kept or removed.
 */
export async function settleAllowedPaths(
  deps: UiServiceDeps,
  requested: readonly AllowedPath[],
  current: readonly AllowedPath[] = [],
): Promise<AllowedPath[]> {
  const settled: AllowedPath[] = [];
  for (const entry of requested) {
    const resolved = current.some(known => sameAllowedTarget(known, entry))
      ? { ...(entry.device ? { device: entry.device } : {}), path: entry.path, write: entry.write }
      : await resolveAllowedPath(deps, entry);
    if (!settled.some(known => sameAllowedTarget(known, resolved))) settled.push(resolved);
  }
  return settled;
}
