import type { FsEntry, FsEntryKind, FsListing, RecentPath } from '@cortex-agent/ui-contract';

// The path picker's pure half, shared by the desktop and mobile composers: where an `@` query starts,
// what it asks for, which rows it offers, and what a pick writes back into the text. A path on a
// connected device is written `<device>:<path>`; one on the server host is a bare absolute path.

/** A path the user picked: on the server host (no device) or on a connected device. */
export interface PickedPath {
  device?: string;
  path: string;
  kind: FsEntryKind;
}

/** The `@query` under the caret: `start` is the `@`, `end` the caret. */
export interface PathTrigger {
  start: number;
  end: number;
  /** What follows the `@`, without the opening backtick of a quoted query. */
  query: string;
}

export type PathQuery =
  | { kind: 'roots' }
  | { kind: 'word'; word: string }
  | { kind: 'dir'; device?: string; dir: string; leaf: string };

export interface PathSuggestion {
  key: string;
  /** `folder` is the listed folder itself; `device` a device's home, which can only be entered. */
  kind: 'dir' | 'file' | 'device' | 'folder';
  label: string;
  /** A muted second column: where a recent path lives. */
  detail?: string;
  /** The server host's own home (a device root with no device). */
  host?: boolean;
  /** What a pick inserts; absent for a device root. */
  pick?: PickedPath;
  /** The query that entering this row completes to; absent for a file. */
  enter?: string;
}

export interface PathPickerData {
  recent: RecentPath[];
  /** Online connected devices, by name. */
  devices: string[];
  /** The listing of the queried folder, once it has loaded. */
  listing: FsListing | null;
}

export const MAX_RECENT_ROWS = 8;
export const MAX_FOLDER_ROWS = 50;

// `@` at the start or after whitespace, then either a plain run or a backtick-quoted one that may
// hold spaces until its closing backtick.
const TRIGGER = /(?:^|\s)@(`[^`\n]*|[^\s`]*)$/;
const DEVICE_PREFIX = /^([A-Za-z0-9][\w.-]*):(.*)$/s;
const DRIVE = /^[A-Za-z]:([\\/]|$)/;
const SEPARATOR = /[\\/]/;

export function findPathTrigger(text: string, caret: number): PathTrigger | null {
  const match = TRIGGER.exec(text.slice(0, caret));
  if (!match) return null;
  const raw = match[1];
  return { start: caret - raw.length - 1, end: caret, query: raw.startsWith('`') ? raw.slice(1) : raw };
}

/** `device:rest`, unless the prefix is a Windows drive letter. */
export function splitDevicePrefix(value: string): { device: string; rest: string } | null {
  if (DRIVE.test(value)) return null;
  const match = DEVICE_PREFIX.exec(value);
  return match ? { device: match[1], rest: match[2] } : null;
}

function isPathLike(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || value === '~' || value.startsWith('~/')
    || DRIVE.test(value);
}

function dirQuery(path: string, device?: string): PathQuery {
  const at = device ? { device } : {};
  if (path === '~') return { kind: 'dir', ...at, dir: '~/', leaf: '' };
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) return { kind: 'dir', ...at, dir: `${path}/`, leaf: '' };
  return { kind: 'dir', ...at, dir: path.slice(0, cut + 1), leaf: path.slice(cut + 1) };
}

/** A path typed in the browser's field, on the device it has chosen: a bare name is under home. */
export function browseQuery(device: string | undefined, input: string): PathQuery {
  return dirQuery(isPathLike(input) ? input : `~/${input}`, device);
}

export function parsePathQuery(query: string): PathQuery {
  if (query === '') return { kind: 'roots' };
  const prefixed = splitDevicePrefix(query);
  if (prefixed) return browseQuery(prefixed.device, prefixed.rest);
  return isPathLike(query) ? dirQuery(query) : { kind: 'word', word: query };
}

/** The `fs.list` input a folder query needs; null when the query lists nothing. */
export function listTarget(query: PathQuery): { device?: string; path: string; showHidden: boolean } | null {
  if (query.kind !== 'dir') return null;
  return { ...(query.device ? { device: query.device } : {}), path: query.dir, showHidden: query.leaf.startsWith('.') };
}

export function filterEntries(entries: FsEntry[], leaf: string): FsEntry[] {
  const needle = leaf.toLowerCase();
  const hidden = leaf.startsWith('.');
  const hits = entries.filter((entry) => (hidden || !entry.name.startsWith('.'))
    && entry.name.toLowerCase().startsWith(needle));
  return [...hits.filter((entry) => entry.kind === 'dir'), ...hits.filter((entry) => entry.kind !== 'dir')];
}

export function joinPath(dir: string, name: string): string {
  if (SEPARATOR.test(dir.slice(-1))) return dir + name;
  const separator = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir + separator + name;
}

/** `path`, or `device:path` for a path on a connected device. */
export function displayPath(target: { device?: string; path: string }): string {
  return target.device ? `${target.device}:${target.path}` : target.path;
}

/** How a picked path is written into the message: backticked when it holds whitespace. */
export function formatPathToken(target: { device?: string; path: string }): string {
  const text = displayPath(target);
  return /\s/.test(text) ? `\`${text}\`` : text;
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed;
}

function replaceTrigger(text: string, trigger: PathTrigger, replacement: string): { text: string; caret: number } {
  return { text: text.slice(0, trigger.start) + replacement + text.slice(trigger.end), caret: trigger.start + replacement.length };
}

/** Swap the `@query` for the picked path, followed by a space unless one is already there. */
export function applyPathPick(
  text: string, trigger: PathTrigger, picked: PickedPath, lead = '',
): { text: string; caret: number } {
  const spaced = /^\s/.test(text.slice(trigger.end)) ? '' : ' ';
  const next = replaceTrigger(text, trigger, lead + formatPathToken(picked) + spaced);
  return spaced ? next : { ...next, caret: next.caret + 1 };
}

/** Put a path picked outside the text (the ＋ menu's browser) at the caret, spaced from its
 *  neighbours. */
export function insertPathAt(text: string, caret: number, picked: PickedPath): { text: string; caret: number } {
  const at = Math.min(Math.max(caret, 0), text.length);
  const lead = at > 0 && !/\s/.test(text[at - 1]) ? ' ' : '';
  return applyPathPick(text, { start: at, end: at, query: '' }, picked, lead);
}

/** Rewrite the query to the entered folder, quoting it once it holds whitespace. */
export function applyPathEnter(text: string, trigger: PathTrigger, query: string): { text: string; caret: number } {
  return replaceTrigger(text, trigger, /\s/.test(query) ? `@\`${query}` : `@${query}`);
}

function recentRow(recent: RecentPath): PathSuggestion {
  const shown = displayPath(recent);
  return {
    key: `recent:${shown}`, kind: recent.kind, label: basename(recent.path), detail: shown,
    pick: { ...(recent.device ? { device: recent.device } : {}), path: recent.path, kind: recent.kind },
    ...(recent.kind === 'dir' ? { enter: `${shown}/` } : {}),
  };
}

function deviceRow(device: string | undefined): PathSuggestion {
  const label = device ? `${device}:~` : '~';
  return { key: `device:${device ?? ''}`, kind: 'device', label, enter: `${label}/`, ...(device ? {} : { host: true }) };
}

function rootRows(data: PathPickerData): PathSuggestion[] {
  return [
    ...data.recent.slice(0, MAX_RECENT_ROWS).map(recentRow),
    deviceRow(undefined),
    ...data.devices.map(deviceRow),
  ];
}

function wordRows(word: string, data: PathPickerData): PathSuggestion[] {
  const needle = word.toLowerCase();
  const recent = data.recent.filter((item) => basename(item.path).toLowerCase().includes(needle));
  const devices = data.devices.filter((device) => device.toLowerCase().startsWith(needle));
  return [...recent.slice(0, MAX_RECENT_ROWS).map(recentRow), ...devices.map(deviceRow)];
}

function entryRow(entry: FsEntry, query: Extract<PathQuery, { kind: 'dir' }>, listing: FsListing): PathSuggestion {
  const device = query.device ? { device: query.device } : {};
  const path = joinPath(listing.path, entry.name);
  const typed = displayPath({ ...device, path: joinPath(query.dir, entry.name) });
  return {
    key: `entry:${entry.name}`, kind: entry.kind, label: entry.name,
    pick: { ...device, path, kind: entry.kind },
    ...(entry.kind === 'dir' ? { enter: `${typed}/` } : {}),
  };
}

function folderRow(query: Extract<PathQuery, { kind: 'dir' }>, listing: FsListing): PathSuggestion {
  const device = query.device ? { device: query.device } : {};
  return {
    key: 'folder', kind: 'folder', label: displayPath({ ...device, path: listing.path }),
    pick: { ...device, path: listing.path, kind: 'dir' },
  };
}

function dirRows(query: Extract<PathQuery, { kind: 'dir' }>, listing: FsListing | null): PathSuggestion[] {
  if (!listing) return [];
  const rows = filterEntries(listing.entries, query.leaf).slice(0, MAX_FOLDER_ROWS)
    .map((entry) => entryRow(entry, query, listing));
  return query.leaf === '' ? [...rows, folderRow(query, listing)] : rows;
}

/** The rows an `@` query offers. A bare word searches only recent names and device names. */
export function buildPathSuggestions(query: PathQuery, data: PathPickerData): PathSuggestion[] {
  if (query.kind === 'roots') return rootRows(data);
  if (query.kind === 'word') return wordRows(query.word, data);
  return dirRows(query, data.listing);
}
