// Directory listings on the server host, for the path picker: names and kinds only, never contents.
// A connected device answers the same question through its client's `list` action, which follows
// the same rules (cap, order, `~`, hidden entries).

import { promises as fsp, type Dirent } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from './i18n.js';

/** Most entries one listing returns; the rest are dropped and `truncated` is set. */
export const LIST_ENTRY_CAP = 500;

export type DirEntryKind = 'dir' | 'file';

export interface DirListing {
  /** The listed directory, absolute (`~` expanded). */
  path: string;
  /** Its parent directory; null at a filesystem root. */
  parent: string | null;
  /** Directories first, then files; within each, dot-entries after the rest, then by name. */
  entries: Array<{ name: string; kind: DirEntryKind }>;
  truncated: boolean;
}

/** A failure the UI shows as is; `code` is the ui-service error code it maps to. */
export function pathError(code: 'not-found' | 'invalid-args' | 'not-available', message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** `~` and `~/…` start at the server user's home; anything else must already be absolute. */
export function resolveServerPath(input: string, home: string = os.homedir()): string {
  const raw = input.trim();
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.resolve(home, raw.slice(2));
  if (!path.isAbsolute(raw)) throw pathError('invalid-args', t('ui.fs.notAbsolute', { path: input }));
  return path.resolve(raw);
}

const READ_ERRORS: Record<string, (dir: string) => Error> = {
  ENOENT: dir => pathError('not-found', t('ui.fs.notFound', { path: dir })),
  ENOTDIR: dir => pathError('not-found', t('ui.fs.notDirectory', { path: dir })),
  EACCES: dir => pathError('not-available', t('ui.fs.denied', { path: dir })),
  EPERM: dir => pathError('not-available', t('ui.fs.denied', { path: dir })),
};

async function readDirectory(dir: string): Promise<Dirent[]> {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    const mapped = READ_ERRORS[(error as NodeJS.ErrnoException).code ?? ''];
    throw mapped ? mapped(dir) : error;
  }
}

/** A symlink is listed as what it points at; one that points nowhere is a file. */
async function kindOf(dir: string, dirent: Dirent): Promise<DirEntryKind> {
  if (!dirent.isSymbolicLink()) return dirent.isDirectory() ? 'dir' : 'file';
  try {
    return (await fsp.stat(path.join(dir, dirent.name))).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'file';
  }
}

function compareEntries(a: { name: string; kind: DirEntryKind }, b: { name: string; kind: DirEntryKind }): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
  const hidden = Number(a.name.startsWith('.')) - Number(b.name.startsWith('.'));
  return hidden || a.name.localeCompare(b.name);
}

/** List one directory on the server host; dot-entries only with `showHidden`. */
export async function listLocalDirectory(
  input: string,
  opts: { showHidden?: boolean; home?: string } = {},
): Promise<DirListing> {
  const dir = resolveServerPath(input, opts.home);
  const dirents = await readDirectory(dir);
  const visible = opts.showHidden ? dirents : dirents.filter((dirent) => !dirent.name.startsWith('.'));
  const entries = await Promise.all(visible.map(async (dirent) => ({
    name: dirent.name, kind: await kindOf(dir, dirent),
  })));
  entries.sort(compareEntries);
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    entries: entries.slice(0, LIST_ENTRY_CAP),
    truncated: entries.length > LIST_ENTRY_CAP,
  };
}
