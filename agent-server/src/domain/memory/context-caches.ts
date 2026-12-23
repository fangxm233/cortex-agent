import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '@core/paths.js';
// The same directories and file names the rules-loader and agents-md-injector hooks write.
import { agentsMdCacheDir, isValidSessionId, rulesCacheDir } from '../../../defaults/hooks/cortex-context-lib.mjs';

/**
 * Forget which path-scoped rules and AGENTS.md files a session has already been shown, so the hooks
 * inject them again. Compaction drops the injected copies from the conversation; the hooks' dedup
 * caches would otherwise keep treating them as present.
 *
 * The hooks key a session's cache by whichever id they were given — the Cortex session id or the
 * backend's own — so every id the session goes by is cleared. Best-effort: a missing or busy file is
 * simply skipped.
 */
export function forgetInjectedContext(sessionIds: ReadonlyArray<string | null | undefined>, home: string = DATA_DIR): void {
  const dirs = [rulesCacheDir(home), agentsMdCacheDir(home)];
  for (const id of new Set(sessionIds)) {
    if (!isValidSessionId(id)) continue;
    for (const dir of dirs) {
      try {
        rmSync(join(dir, `${id}.json`), { force: true });
      } catch { /* best-effort */ }
    }
  }
}
