// The `list` action: one directory's entries for the server's path picker. Names and kinds only —
// a listing never opens a file.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ListEntry, ListParams, ListResult } from './protocol.js';

/** Most entries one listing returns; the rest are dropped and `truncated` is set. */
export const LIST_ENTRY_CAP = 500;

/** The machine a path is resolved on: which path syntax applies and where `~` points. */
export interface ListHost {
  platform: NodeJS.Platform;
  homedir: string;
}

const LOCAL_HOST: ListHost = { platform: process.platform, homedir: os.homedir() };

const ERROR_TEXT: Record<string, string> = {
  ENOENT: 'Directory not found',
  ENOTDIR: 'Not a directory',
  EACCES: 'Permission denied',
  EPERM: 'Permission denied',
};

function flavor(host: ListHost): typeof path.posix {
  return host.platform === 'win32' ? path.win32 : path.posix;
}

/** git-bash spells `C:\x` as `/c/x`; a bare drive `C:` means its root. */
function windowsSpelling(raw: string): string {
  const gitBash = raw.match(/^\/([A-Za-z])(?:\/(.*))?$/);
  if (gitBash) return `${gitBash[1].toUpperCase()}:\\${(gitBash[2] ?? '').replace(/\//g, '\\')}`;
  return /^[A-Za-z]:$/.test(raw) ? `${raw}\\` : raw;
}

/** An absolute path on `host`: `~` and `~/…` start at its home, anything else must be absolute. */
export function resolveListPath(input: string, host: ListHost = LOCAL_HOST): string {
  const p = flavor(host);
  const raw = input.trim();
  if (raw === '~') return p.resolve(host.homedir);
  if (/^~[\\/]/.test(raw)) return p.resolve(host.homedir, raw.slice(2));
  const spelled = host.platform === 'win32' ? windowsSpelling(raw) : raw;
  if (!p.isAbsolute(spelled)) throw new Error(`Path must be absolute or start with ~: ${input}`);
  return p.resolve(spelled);
}

/** The parent directory, or null at a filesystem root. */
export function parentOf(dir: string, host: ListHost = LOCAL_HOST): string | null {
  const parent = flavor(host).dirname(dir);
  return parent === dir ? null : parent;
}

/** A symlink is listed as what it points at; one that points nowhere is a file. */
async function kindOf(dir: string, dirent: fs.Dirent): Promise<ListEntry['kind']> {
  if (!dirent.isSymbolicLink()) return dirent.isDirectory() ? 'dir' : 'file';
  try {
    return (await fs.promises.stat(path.join(dir, dirent.name))).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'file';
  }
}

function compareEntries(a: ListEntry, b: ListEntry): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  const hidden = Number(a.name.startsWith('.')) - Number(b.name.startsWith('.'));
  return hidden || a.name.localeCompare(b.name);
}

async function readDirectory(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    const text = ERROR_TEXT[(error as NodeJS.ErrnoException).code ?? ''];
    throw text ? new Error(`${text}: ${dir}`) : error;
  }
}

/** List one directory: directories first, then files, each by name; dot-entries only on request. */
export async function listDirectory(params: ListParams, host: ListHost = LOCAL_HOST): Promise<ListResult> {
  const dir = resolveListPath(params.path, host);
  const dirents = await readDirectory(dir);
  const visible = params.showHidden ? dirents : dirents.filter((dirent) => !dirent.name.startsWith('.'));
  const entries = await Promise.all(visible.map(async (dirent) => ({
    name: dirent.name, kind: await kindOf(dir, dirent),
  })));
  entries.sort(compareEntries);
  return {
    path: dir,
    parent: parentOf(dir, host),
    entries: entries.slice(0, LIST_ENTRY_CAP),
    truncated: entries.length > LIST_ENTRY_CAP,
  };
}
