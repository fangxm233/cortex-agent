import { apiBase, authHeaders, isDesktopShell, isNativeShell, isMobileShell, readDesktopConfig } from './desktop-config';
import { hasNativeCapability, safeInvoke, type NativeInvokeResult } from './native-bridge';

const DOWNLOAD_PATH = '/api/files/download';
const BOARD_ASSET_PATH = '/api/boards/asset';
const BOARD_FILE_SCHEME = 'board:';

// A plain browser download is a no-op inside native WebViews, so shell modes use native commands.
// The canonical bridge keeps missing/older shell capabilities observable without touching globals.

/** A previewable path for a file in a project's `boards/` tree. Board files live outside the
 *  workspace, so they are served by the board asset route; every previewer and download builds its
 *  URL through `fileDownloadUrl`, which is the one place that tells the two apart. */
export function boardFilePath(projectId: string, projectRelPath: string): string {
  return `${BOARD_FILE_SCHEME}${encodeURIComponent(projectId)}/${projectRelPath}`;
}

export function parseBoardFilePath(path: string): { projectId: string; relPath: string } | null {
  if (!path.startsWith(BOARD_FILE_SCHEME)) return null;
  const rest = path.slice(BOARD_FILE_SCHEME.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  return { projectId: decodeURIComponent(rest.slice(0, slash)), relPath: rest.slice(slash + 1) };
}

export function boardAssetUrl(projectId: string, relPath: string, disposition: 'inline' | 'attachment' = 'inline'): string {
  const qs = new URLSearchParams({ projectId, path: relPath, disposition });
  return `${apiBase()}${BOARD_ASSET_PATH}?${qs.toString()}`;
}

/** Build the download URL for a UI-relative `workspace/…` path (or a `boardFilePath`).
 *  `disposition=inline` for preview. */
export function fileDownloadUrl(relPath: string, disposition: 'inline' | 'attachment' = 'attachment'): string {
  const board = parseBoardFilePath(relPath);
  if (board) return boardAssetUrl(board.projectId, board.relPath, disposition);
  const qs = new URLSearchParams({ path: relPath, disposition });
  return `${apiBase()}${DOWNLOAD_PATH}?${qs.toString()}`;
}

/** Fetch a workspace file's bytes (authenticated) and return an object URL. Caller revokes it. */
export async function fetchFileObjectUrl(relPath: string, disposition: 'inline' | 'attachment' = 'inline', signal?: AbortSignal): Promise<string> {
  const res = await fetch(fileDownloadUrl(relPath, disposition), { headers: authHeaders(), signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`); // shown under the localized "download failed" toast title, so no English prefix
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

/** Result of a download. `savedPath` is the absolute on-disk path in the native shell (returned by
 *  `save_download`); it is undefined in the browser, where the download is handed to the browser's
 *  own download manager and the final location is not observable to the page. */
export interface DownloadResult {
  savedPath?: string;
}

/**
 * Save a workspace file to disk. A plain browser `<a download>` / `window.open(blob)` is a no-op
 * inside the Tauri WebView, so the native shell routes downloads through native commands:
 *   - Android (mobile shell): hand the authenticated file URL to the system DownloadManager
 *     (`plugin:cortex-download|download`), which saves into the PUBLIC Downloads folder and raises
 *     the native "download complete" notification. No location is returned (the OS notification is
 *     the feedback), so `savedPath` is undefined.
 *   - Desktop: fetch the bytes and hand them to `save_download`, which writes them to the OS
 *     download dir and returns the saved absolute path.
 *   - Browser / ui-http: the normal `<a download>`.
 */
function throwNativeFailure(result: NativeInvokeResult<unknown>): void {
  if (!result.ok && result.reason === 'failed') throw result.error;
}

async function nativeDownload(url: string, name: string): Promise<DownloadResult | null> {
  if (isMobileShell()) {
    const result = await safeInvoke('plugin:cortex-download|download', {
      url,
      fileName: name,
      token: authHeaders()['x-cortex-token'],
    });
    throwNativeFailure(result);
    return result.ok ? {} : null;
  }
  const res = await fetch(url, { headers: authHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = Array.from(new Uint8Array(await res.arrayBuffer()));
  const result = await safeInvoke('save_download', { name, bytes });
  throwNativeFailure(result);
  return result.ok ? { savedPath: result.value } : null;
}

function browserDownload(objUrl: string, name: string): void {
  const anchor = document.createElement('a');
  anchor.href = objUrl;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
}

export async function downloadFile(relPath: string, fileName?: string): Promise<DownloadResult> {
  return downloadUrl(fileDownloadUrl(relPath, 'attachment'), fileName ?? relPath.split('/').pop() ?? 'download');
}

/** Save what an authenticated GET `url` on this server returns, under `name`. */
export async function downloadUrl(url: string, name: string): Promise<DownloadResult> {
  if (isNativeShell() && hasNativeCapability('invoke')) {
    const downloaded = await nativeDownload(url, name);
    if (downloaded) return downloaded;
  }
  const res = await fetch(url, { headers: authHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`); // shown under the localized "download failed" toast title
  browserDownload(URL.createObjectURL(await res.blob()), name);
  return {};
}

/**
 * Open a saved file with the OS default application (desktop download-complete toast "Open file"
 * action). Native shell only — invokes the `open_path` Tauri command with the absolute path that
 * `save_download` returned. A no-op off-shell (a plain browser cannot open a local file path). */
export async function openPath(absPath: string): Promise<void> {
  if (!isNativeShell()) return;
  const result = await safeInvoke('open_path', { path: absPath });
  throwNativeFailure(result);
}

/**
 * Reveal a saved file in the OS file manager — opens its containing folder, selecting the file where
 * the platform supports it (desktop toast "Open folder" action). Native shell only — invokes the
 * `reveal_path` Tauri command. A no-op off-shell. */
export async function revealPath(absPath: string): Promise<void> {
  if (!isNativeShell()) return;
  const result = await safeInvoke('reveal_path', { path: absPath });
  throwNativeFailure(result);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether a folder on the server's machine can be opened here: only in the desktop app connected
 *  to a server on this same machine. A remote server's path means nothing to this file manager. */
export function canRevealServerPath(): boolean {
  if (!isDesktopShell()) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(readDesktopConfig()?.serverUrl ?? '').hostname);
  } catch {
    return false;
  }
}
