import { useCallback } from 'react';
import { useToastOptional } from '@/design';
import type { ToastAction } from '@/design';
import { useVocabOptional, type Vocab } from '@/i18n';
import { downloadFile, downloadUrl, openPath, revealPath, type DownloadResult } from '@/lib/files';
import { isMobileShell } from '@/lib/desktop-config';
import { nativeErrorText } from '@/lib/native-error';

//
// Mobile native shell is intentionally skipped: Android surfaces its own OS notification
// (`save_download` / DownloadManager), so an in-app bubble would only repeat it. There the plain
// `downloadFile` runs and the OS notification is the feedback.

/** A failed download in the UI language: `save_download` rejects with `code: detail` (desktop/src-tauri/src/files.rs). */
export function downloadErrorText(error: unknown, L: Vocab): string {
  return nativeErrorText(error, {
    download_dir_unavailable: L.downloadErrDir,
    download_dir_create_failed: L.downloadErrCreateDir,
    download_write_failed: L.downloadErrWrite,
  });
}

type RunDownload = () => Promise<DownloadResult>;

/** Runs one download with the shared feedback: the OS notification on Android, a toast elsewhere. */
function useDownloadRunner(): (run: RunDownload, name: string) => void {
  // Optional so a consumer rendered bare in an isolated test (no ToastProvider / LangProvider) still
  // works — it just downloads without a toast. In the real app both providers are always in scope.
  const toastCtx = useToastOptional();
  const L = useVocabOptional();

  return useCallback(
    (run: RunDownload, name: string) => {
      void (async () => {
        if (isMobileShell()) {
          // Android's OS notification is the feedback; swallow errors so one failed file in a batch
          // does not reject the whole forEach.
          await run().catch(() => undefined);
          return;
        }
        try {
          const { savedPath } = await run();
          // Desktop native shell returns the absolute on-disk path → offer Open file / Open folder
          // actions (they invoke the `open_path` / `reveal_path` Tauri commands). The browser has no
          // observable location, so it just shows the file name with no actions.
          const actions: ToastAction[] | undefined = savedPath
            ? [
                { label: L.wbFileOpenFile, onClick: () => void openPath(savedPath) },
                { label: L.wbFileOpenFolder, onClick: () => void revealPath(savedPath) },
              ]
            : undefined;
          toastCtx?.toast({
            title: L.wbFileDownloadDone,
            description: savedPath
              ? L.wbFileSavedTo.replace('{path}', savedPath)
              : name,
            tone: 'done',
            // Give the user time to reach the action buttons (the stack pauses the timer on hover).
            duration: actions ? 10_000 : undefined,
            actions,
          });
        } catch (err) {
          toastCtx?.toast({
            title: L.wbFileDownloadFailed,
            description: downloadErrorText(err, L),
            tone: 'failed',
          });
        }
      })();
    },
    [toastCtx, L],
  );
}

export function useDownloadFile(): (relPath: string, name?: string) => void {
  const runDownload = useDownloadRunner();
  return useCallback((relPath: string, name?: string) => {
    runDownload(() => downloadFile(relPath, name), name ?? relPath.split('/').pop() ?? relPath);
  }, [runDownload]);
}

/** Download an authenticated GET on this server (an export route) under `name`. */
export function useDownloadUrl(): (url: string, name: string) => void {
  const runDownload = useDownloadRunner();
  return useCallback((url: string, name: string) => runDownload(() => downloadUrl(url, name), name), [runDownload]);
}
