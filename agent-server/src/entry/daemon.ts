/**
 * Cortex Daemon — Supervisor for app.ts
 *
 * IPC protocol (app.ts → daemon):
 *   { type: 'busy' }  — a request is being processed, defer restart
 *   { type: 'idle' }  — done processing, safe to restart
 *
 * IPC protocol (daemon → app.ts, see entry/daemon-notice.ts):
 *   { type: 'rebuild-aborted', text } — pipeline stopped early; app.ts broadcasts it as an
 *   error-level system notice. The daemon has no platform adapter, so this is its only
 *   way to reach the operator.
 *   { type: 'rebuild-hold', hold, phase, reason } — admission control for the last seconds before
 *   this process is replaced: while `hold` is true the app refuses to START new turns, because a
 *   turn spawned now is orphaned by the SIGTERM. Scope is deliberately narrow — the install and
 *   restart steps and a restart an install still owes, never the build and never a restart that
 *   merely waits for idle (see `rebuildHoldsTurns`, `queueRestart`). Re-sent on every
 *   phase change: the app's hold expires on its own, so a daemon that dies mid-pipeline fails open
 *   instead of muting the app forever.
 *
 * Rebuild progress:
 *   The pipeline publishes its plan and each step transition to STORE_DIR/daemon-rebuild.json
 *   (core/rebuild-progress.ts), which `system.daemonStatus` reads for the daemon page. It is a file
 *   and not in-app state on purpose: the pipeline's last act replaces the process that would have
 *   held it, so only a file can tell the new app what the rebuild it was born from did.
 *
 * Restart serialization:
 *   Only ONE restart cycle (stop → start) runs at a time. Concurrent requests
 *   are absorbed into `pendingRestart` and consumed after the cycle completes.
 *   The crash-recovery timer is tracked and cancelled on intentional restarts.
 *
 * Source-watch rebuild loop:
 *   When CORTEX_REPO is set and ${CORTEX_REPO}/src exists, daemon watches
 *   src/**\/*.ts and on change runs: build the workspace packages (see `planRebuildLanes`) → install
 *   into the install root → restart() the app.js child from the freshly installed dist. The daemon
 *   process itself does NOT reload — if you edit daemon.ts you must manually
 *   `cortex daemon` restart to pick up the new daemon code.
 *
 *   After the build lanes, a fresh temporary bundle stage is validated before the second idle
 *   gate. Matching bundled installs receive whole staged directories; other installs use npm
 *   pack → install -g of the stage, then restore local source maps. CORTEX_REBUILD_BUNDLE=0 at
 *   daemon startup retains the original source fast-install / lifecycle-pack rollback path.
 *
 *   The build runs as concurrent lanes. One lane is an ordered chain, and its order is
 *   load-bearing: ui-contract re-exports the server's dist types and web typechecks against
 *   ui-contract's built dist, so skipping the middle package makes web fail on every newly added
 *   server DTO. Web's bundle and its dependency check read only web sources, so they start at t=0
 *   beside that chain instead of waiting behind it.
 *
 *   Every step is paid on every rebuild, including web work that a server-only edit almost never
 *   changes, so the cost of each is kept down at the package level rather than by skipping steps
 *   here: the server's tsconfig carries an incremental cache. That cache lives inside dist/ on
 *   purpose — tsc trusts its buildinfo over the filesystem, so a cache that outlived its output
 *   would let a deleted dist file stay deleted.
 *
 *   Any step failing → log + notify the operator + skip (no restart), so an abort never looks
 *   like a no-op restart. Lanes are not cancelled when a sibling fails: each runs to its end, so
 *   the notice names every step that failed rather than whichever finished first.
 *
 *   busy/idle gating is checked twice, because only the tail of the pipeline is dangerous to a live
 *   turn. Once before the build, and again after it: the build takes minutes, so a turn can have
 *   started meanwhile, and everything past that point replaces the files app.js is running from and
 *   then kills it. A busy child there parks the reason in `pendingRebuild` and the whole pipeline
 *   runs again on the idle transition — waiting for real work to finish, rather than refusing it.
 *
 * Manual upgrade workflow (still supported):
 *   npm run build && npm pack && npm install -g ./cortex-agent-server-X.Y.Z.tgz   (package: @cortex-agent/server)
 *   The postinstall-restart-trigger.mjs touches .restart, which the .restart
 *   watcher below picks up. In dev mode (CORTEX_REPO set) this triggers the full
 *   rebuild pipeline; in production mode it just respawns app.js.
 */

import { fork } from 'child_process';
import {
  watch,
  existsSync,
  unlinkSync,
  statSync,
  writeFileSync,
  readdirSync,
  type FSWatcher,
} from 'fs';
import * as path from 'path';
import { createLogger } from '@core/log.js';
import { t, setLocale, normalizeLocale } from '@core/i18n.js';
import { loadLang } from '@domain/system/preferences.js';
import { loadRuntimeDotenv } from '@core/runtime-env.js';
import { EXIT_PORT_UNAVAILABLE, clearAppStop, readAppStop } from '@core/app-stop.js';
import { createResilientWatchMonitor, type WatchMonitor } from '@core/resilient-watch.js';
import { isMainModule, moduleDir } from '@core/utils.js';
import {
  DATA_DIR, CONFIG_DIR, INSTALL_ROOT, DAEMON_PID_FILE, DAEMON_CHILD_PID_FILE, RESTART_TRIGGER_FILE,
} from '@core/paths.js';
import { runSourceRebuild, type SourceRebuildOptions } from './source-rebuild.js';
import { planRebuildStepNames, spawnRebuildCommand } from './source-rebuild-build.js';
export { planRebuildLanes, planRebuildStepNames, type RebuildStep } from './source-rebuild-build.js';
import { tryAcquireSingletonLock, releaseSingletonLock as releaseLock } from '@core/singleton-lock.js';
import { ensureOwnBinsOnPath } from '@domain/system/own-bin-path.js';
import { captureProcessCrash } from '@domain/telemetry/crash.js';
import { CHILD_EXIT_ENV, encodeChildExit } from '@domain/telemetry/child-exit.js';
import {
  finishRebuildStep,
  planRebuildProgress,
  settleRebuildProgress,
  startRebuildStep,
  writeRebuildProgress,
  type RebuildProgress,
  type RebuildStepName,
} from '@core/rebuild-progress.js';

// Load .env BEFORE reading any CORTEX_* env vars below. Mirrors app.ts §61 — the
// daemon needs CORTEX_REPO (and potentially other vars) from .env, not just from
// the OS shell env. Must be sync and before the `CORTEX_REPO` constant below.
// The keys the shell set are remembered so each child gets the .env as it is now (see childEnv).
const SHELL_ENV_KEYS = new Set(Object.keys(process.env));
loadRuntimeDotenv(path.join(CONFIG_DIR, '.env'));
const DOTENV_KEYS = new Set(Object.keys(process.env).filter((key) => !SHELL_ENV_KEYS.has(key)));

// --- Logger ---
const log = createLogger('daemon');

// --- Paths ---
const MODULE_DIR = moduleDir(import.meta.url);

// --- Config ---
const APP_ENTRY = path.join(MODULE_DIR, 'app.js');
const ENV_FILE = path.join(CONFIG_DIR, '.env');
const CORTEX_REPO = process.env.CORTEX_REPO ?? '';
const REBUILD_BUNDLE = process.env.CORTEX_REBUILD_BUNDLE !== '0';
const SRC_WATCH_PATH = CORTEX_REPO ? path.join(CORTEX_REPO, 'src') : '';
// Monorepo root is the parent of the agent-server repo (e.g. /srv/cortex).
// Web SPA lives under MONOREPO_ROOT/web/ and must be built before packing.
const MONOREPO_ROOT = CORTEX_REPO ? path.dirname(CORTEX_REPO) : '';
const WEB_DIR = MONOREPO_ROOT ? path.join(MONOREPO_ROOT, 'web') : '';
// ui-contract re-exports the server's ui-service DTO types and the web SPA resolves them through
// this package's BUILT dist — so it must be rebuilt between the two, or web's typecheck fails on
// every newly added server DTO. Only these three workspace packages are in the hot path: a blanket
// `pnpm -r run build` would also drag in desktop's `tauri build` and the worker's `wrangler deploy`.
const UI_CONTRACT_DIR = MONOREPO_ROOT ? path.join(MONOREPO_ROOT, 'packages', 'ui-contract') : '';
const DEBOUNCE_MS = 800;          // .restart / .env — fast
const BUILD_DEBOUNCE_MS = 2500;   // src/*.ts — slower, build takes seconds anyway
const BACKOFF_INITIAL = 1000;
const BACKOFF_MAX = 30_000;
const HEALTHY_THRESHOLD = 10_000; // if alive > 10s, reset backoff

// Src-watch filter: paths under SRC_WATCH_PATH that should NOT trigger a rebuild.
const SRC_IGNORE_PREFIXES = ['tests/', 'tmp/', 'node_modules/', 'dist/', 'vendor/'];
const SRC_IGNORE_SUFFIXES = ['.d.ts', '.test.ts', '.spec.ts'];

// --- State ---
let child = null;
let childStartedAt = 0;
let backoff = BACKOFF_INITIAL;
let restartTimer = null;        // debounce timer for .restart / .env
let rebuildTimer = null;        // debounce timer for src/*.ts
let crashRecoveryTimer = null;  // timer from crash handler's auto-restart
let shuttingDown = false;
let childBusy = false;          // true when app.ts is processing a request
let pendingRestart: QueuedRestart | null = null; // restart deferred to the next idle transition
let pendingRebuild: string | null = null; // reason string if rebuild is deferred (busy or in-flight)
let restarting = false;         // true while restart() stop→start cycle is in progress
let rebuilding = false;         // true while runRebuildPipeline() is running
let nextRestartReason: string | null = null; // forwarded to next child via CORTEX_RESTART_REASON
let nextChildExit: string | null = null;      // forwarded via CORTEX_CHILD_EXIT (telemetry crash report)
let watchMonitors: WatchMonitor[] = [];
let rebuildProgress: RebuildProgress | null = null; // published pipeline state (file + child IPC)

/** What the supervisor may push down the fork IPC channel. Consumed by entry/daemon-notice.ts. */
type DaemonToChildMessage =
  | { type: 'rebuild-aborted'; text: string }
  | { type: 'rebuild-hold'; hold: boolean; phase: string | null; reason: string | null };

// Daemon logs are written by the centralized logger (src/core/log.ts)
// — console + daily-rotating file output in DATA_DIR/logs/.

// --- Cancel all pending restart timers ---
function cancelPendingTimers() {
  if (crashRecoveryTimer) { clearTimeout(crashRecoveryTimer); crashRecoveryTimer = null; }
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (rebuildTimer) { clearTimeout(rebuildTimer); rebuildTimer = null; }
}

/**
 * The daemon's env with the .env values re-read. The daemon loads .env once, so without this a
 * changed value (a new CORTEX_UI_PORT after a port conflict) would never reach the child it
 * restarts for that very change. Values the shell set still win, as they do at first load.
 */
export function childEnv(
  base: NodeJS.ProcessEnv = process.env, envFile = ENV_FILE,
  shellKeys: ReadonlySet<string> = SHELL_ENV_KEYS, dotenvKeys: ReadonlySet<string> = DOTENV_KEYS,
): NodeJS.ProcessEnv {
  const env = { ...base };
  const fileEnv: NodeJS.ProcessEnv = {};
  loadRuntimeDotenv(envFile, fileEnv);
  for (const key of dotenvKeys) if (!(key in fileEnv)) delete env[key];
  for (const [key, value] of Object.entries(fileEnv)) if (!shellKeys.has(key)) env[key] = value;
  return env;
}

export function buildChildProcessConfig(
  restartReason: string | null = null, childExit: string | null = null,
) {
  const stdio: ('pipe' | 'ignore' | 'ipc')[] = ['pipe', 'ignore', 'ignore', 'ipc'];
  const env = childEnv();
  delete env.CORTEX_RESTART_REASON;
  delete env[CHILD_EXIT_ENV];
  if (restartReason) env.CORTEX_RESTART_REASON = restartReason;
  if (childExit) env[CHILD_EXIT_ENV] = childExit;
  return {
    cwd: DATA_DIR,
    windowsHide: true,
    stdio,
    // Local maps remain available, but startup measurements favor opt-in via inherited NODE_OPTIONS.
    execArgv: [],
    env,
  };
}

// --- Child Process Management ---
function startChild() {
  if (shuttingDown) return;
  if (child) {
    log.info('startChild called but child already running — skipping.');
    return;
  }

  const reasonForChild = nextRestartReason;
  const childExit = nextChildExit;
  nextRestartReason = null;
  nextChildExit = null;
  log.info(reasonForChild ? `Starting app.ts (reason: ${reasonForChild})...` : 'Starting app.ts...');
  childStartedAt = Date.now();
  childBusy = false;
  pendingRestart = null;
  clearAppStop();

  child = fork(APP_ENTRY, [], buildChildProcessConfig(reasonForChild, childExit));

  // Daemon only logs its own messages; app.ts handles its own output independently.

  log.info(`app.ts started — PID ${child.pid}`);

  // Persist child PID so CLI (daemon status / daemon restart --hard) can find it
  try { writeFileSync(DAEMON_CHILD_PID_FILE, String(child.pid), 'utf8'); } catch {}

  // IPC: app.ts tells us when it's busy/idle
  child.on('message', onChildMessage);
  child.on('exit', onChildExit);
}

function onChildIdle(): void {
  childBusy = false;
  const note = pendingRestart
    ? ` (pending restart: ${pendingRestart.reason})`
    : pendingRebuild
      ? ` (pending rebuild: ${pendingRebuild})`
      : '';
  log.info(`IPC ← app.ts: idle${note}`);
  if (pendingRestart) {
    const queued = pendingRestart;
    pendingRestart = null;
    restart(queued.reason, { afterInstall: queued.holdsTurns });
  } else if (pendingRebuild) {
    const reason = pendingRebuild;
    pendingRebuild = null;
    runRebuildPipeline(reason);
  }
}

function onChildMessage(msg): void {
  if (msg?.type === 'busy') {
    log.info(`IPC ← app.ts: busy`);
    childBusy = true;
  } else if (msg?.type === 'idle') {
    onChildIdle();
  }
}

function onChildExit(code, signal): void {
  child = null;
  childBusy = false;

  // Clean up child PID file
  try { if (existsSync(DAEMON_CHILD_PID_FILE)) unlinkSync(DAEMON_CHILD_PID_FILE); } catch {}

  if (shuttingDown) {
    log.info('app.ts exited (shutdown).');
    return;
  }

  // If restart() is driving the stop→start cycle, let it handle startChild()
  if (restarting) {
    if (signal) log.info(`app.ts stopped (signal ${signal}).`);
    return;
  }
  if (!restartsAfterExit(code)) {
    // The next .env change or `cortex daemon restart` starts it again; until then
    // `cortex daemon status` shows why it is stopped.
    const stop = readAppStop();
    log.error(`app.ts stopped: ${stop?.message ?? 'the main port could not be bound'} Not restarting until the configuration changes.`);
    return;
  }
  scheduleCrashRecovery(code, signal);
}

/** Whether an app.js exit is recovered by restarting it. A main port that cannot be bound is not:
 *  another start would fail the same way, and a restart loop would only fill the log. */
export function restartsAfterExit(code: number | null): boolean {
  return code !== EXIT_PORT_UNAVAILABLE;
}

/** Unexpected crash — schedule recovery with backoff. */
function scheduleCrashRecovery(code, signal): void {
  const alive = Date.now() - childStartedAt;
  if (alive > HEALTHY_THRESHOLD) backoff = BACKOFF_INITIAL;

  const crashReason = signal ? `crash (signal ${signal})` : `crash (exit code ${code})`;
  const crashFacts = encodeChildExit({ code, signal, uptimeMs: alive, backoffMs: backoff });
  log.info(signal ? `app.ts killed by signal ${signal}.` : `app.ts exited with code ${code}.`);

  log.info(`Restarting in ${backoff}ms...`);
  cancelPendingTimers();
  crashRecoveryTimer = setTimeout(() => {
    crashRecoveryTimer = null;
    nextRestartReason = crashReason;
    nextChildExit = crashFacts;
    startChild();
  }, backoff);
  backoff = Math.min(backoff * 2, BACKOFF_MAX);
}

function stopChild() {
  return new Promise<void>((resolve) => {
    if (!child) return resolve();

    const c = child; // capture local ref — exit handler sets global child=null
    log.info(`Stopping app.ts (PID ${c.pid})...`);

    const forceKillTimer = setTimeout(() => {
      log.info('Force killing app.ts...');
      try { c.kill('SIGKILL'); } catch {}
    }, 5000);

    c.once('exit', () => {
      clearTimeout(forceKillTimer);
      resolve();
    });

    c.kill('SIGTERM');
  });
}

/**
 * Stop the child and start a fresh one. Resolves once the replacement has been forked.
 *
 * Returns 'deferred' when the cycle did not run: the child was mid-request, or another cycle owns
 * the stop→start, and `pendingRestart` now carries the reason to the next idle transition. Callers
 * that report progress need that distinction — a deferred restart leaves the OLD process serving.
 *
 * A deferred restart waits for real work rather than refusing it; only one owed after an install
 * (`afterInstall`) holds new turns while it waits — see `queueRestart`.
 */
async function restart(reason: string, opts: { afterInstall?: boolean } = {}): Promise<'restarted' | 'deferred'> {
  // Defer while a request is in flight; serialize so only one stop→start cycle runs at a time
  if (childBusy || restarting) {
    log.info(`Restart deferred (${childBusy ? 'app.ts is busy' : 'already restarting'}): ${reason}`);
    pendingRestart = queueRestart(pendingRestart, reason, opts.afterInstall === true);
    if (pendingRestart.holdsTurns) holdChildTurns(true, 'restart', reason);
    return 'deferred';
  }

  cancelPendingTimers();

  log.info(`Restarting: ${reason}`);
  backoff = BACKOFF_INITIAL;
  restarting = true;
  // The window this closes is the one that orphaned a turn on 2026-09-21: app.ts reported idle, the
  // daemon began the stop, and a message landing in the same tick spawned a CLI whose stdout owner
  // died a moment later. Between this line and SIGTERM the child admits nothing new.
  holdChildTurns(true, 'restart', reason);

  await stopChild();
  restarting = false;

  // Absorb any restarts requested during the stop phase —
  // the new child loads the latest code from disk regardless
  if (pendingRestart) {
    log.info(`Absorbed deferred restart: ${pendingRestart.reason}`);
    pendingRestart = null;
  }

  nextRestartReason = reason;
  startChild();
  return 'restarted';
}

// --- File Watching ---

function closeWatchers(watchers: FSWatcher[]): void {
  for (const watcher of watchers.splice(0)) {
    try { watcher.close(); } catch {}
  }
}

/** Recursively watch each directory on Windows, closing partial setup on failure. */
function watchTree(root: string, callback: (eventType: string, filename: string | null) => void): FSWatcher[] {
  const watchers: FSWatcher[] = [];
  const walk = (dir: string) => {
    watchers.push(watch(dir, (eventType, filename) => callback(eventType, filename)));
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      walk(path.join(dir, entry.name));
    }
  };
  try { walk(root); } catch (error) {
    closeWatchers(watchers);
    throw error;
  }
  return watchers;
}

function isDirectory(dir: string): boolean {
  try { return existsSync(dir) && statSync(dir).isDirectory(); } catch { return false; }
}

function handleSourceChange(filename: string | null): void {
  if (!filename) return;
  const changedName = String(filename).replace(/\\/g, '/');
  if (!changedName.endsWith('.ts')) return;
  if (SRC_IGNORE_SUFFIXES.some(suffix => changedName.endsWith(suffix))) return;
  if (SRC_IGNORE_PREFIXES.some(prefix => changedName.startsWith(prefix) || changedName.includes(`/${prefix}`))) return;
  debouncedRebuild(`src change: ${changedName}`);
}

function setupSourceMonitor(): WatchMonitor | null {
  if (!SRC_WATCH_PATH || !isDirectory(SRC_WATCH_PATH)) {
    const detail = CORTEX_REPO
      ? `CORTEX_REPO=${CORTEX_REPO} set but ${SRC_WATCH_PATH} not a directory`
      : 'CORTEX_REPO unset';
    log.warn(`${detail} — src watcher disabled, only .restart trigger available`);
    return null;
  }
  return createResilientWatchMonitor({
    label: `Source ${SRC_WATCH_PATH}`,
    warn: (message) => log.warn(message),
    startWatching: () => {
      if (process.platform === 'win32') {
        const watchers = watchTree(SRC_WATCH_PATH, (_event, filename) => handleSourceChange(filename));
        log.info(`Watching src: ${SRC_WATCH_PATH} (per-directory, *.ts, ${watchers.length} dirs)`);
        return watchers;
      }
      const watcher = watch(SRC_WATCH_PATH, { recursive: true }, (_event, filename) => handleSourceChange(filename));
      log.info(`Watching src: ${SRC_WATCH_PATH} (recursive, *.ts)`);
      return [watcher];
    },
  });
}

function consumeRestartTrigger(): void {
  if (!existsSync(RESTART_TRIGGER_FILE)) return;
  try { unlinkSync(RESTART_TRIGGER_FILE); } catch {}
  if (CORTEX_REPO) {
    debouncedRebuild('manual trigger (.restart file)');
  } else {
    debouncedRestart('manual trigger (.restart file)');
  }
}

function setupRestartTriggerMonitor(): WatchMonitor {
  const triggerDir = path.dirname(RESTART_TRIGGER_FILE);
  const triggerName = path.basename(RESTART_TRIGGER_FILE);
  return createResilientWatchMonitor({
    label: `Restart trigger ${RESTART_TRIGGER_FILE}`,
    warn: (message) => log.warn(message),
    startWatching: () => {
      const watcher = watch(triggerDir, (_event, filename) => {
        if (filename && String(filename) === triggerName) consumeRestartTrigger();
      });
      log.info(`Watching for restart trigger: ${RESTART_TRIGGER_FILE}`);
      return [watcher];
    },
    poll: consumeRestartTrigger,
  });
}

function fileStamp(filePath: string): string | null {
  try {
    const stat = statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** Answers whether the file changed since it last looked. Content changes move mtime or size; an
 *  attribute-only event (a chmod) moves neither and is no change to the environment. */
export function stampChangeDetector(filePath: string): () => boolean {
  let observed = fileStamp(filePath);
  return () => {
    const next = fileStamp(filePath);
    if (next === observed) return false;
    observed = next;
    return true;
  };
}

function startEnvWatcher(envDir: string, envName: string, onChange: () => void): FSWatcher[] {
  const watcher = watch(envDir, (_event, filename) => {
    if (filename && String(filename) === envName) onChange();
  });
  log.info(`Watching env file: ${ENV_FILE}`);
  return [watcher];
}

function setupEnvMonitor(): WatchMonitor | null {
  const envDir = path.dirname(ENV_FILE);
  if (!existsSync(envDir)) return null;
  const envName = path.basename(ENV_FILE);
  const changed = stampChangeDetector(ENV_FILE);
  const check = () => {
    if (changed()) debouncedRestart('env change (.env)');
  };
  return createResilientWatchMonitor({
    label: `Environment file ${ENV_FILE}`,
    startWatching: () => startEnvWatcher(envDir, envName, check),
    poll: check,
    warn: (message) => log.warn(message),
  });
}

function setupWatchers(): WatchMonitor[] {
  const monitors = [setupRestartTriggerMonitor(), setupEnvMonitor()];
  const sourceMonitor = setupSourceMonitor();
  if (sourceMonitor) monitors.push(sourceMonitor);
  return monitors.filter((monitor): monitor is WatchMonitor => monitor !== null);
}

function debouncedRestart(reason) {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    restart(reason);
  }, DEBOUNCE_MS);
}

function debouncedRebuild(reason: string) {
  if (rebuildTimer) clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    runRebuildPipeline(reason);
  }, BUILD_DEBOUNCE_MS);
}

// --- Rebuild Pipeline ---
/** The text shown to the operator when the pipeline stops early. Spells out the consequence
 *  explicitly: an aborted rebuild leaves the *previous* build running, so a silent abort looks
 *  exactly like "my restart did nothing". */
export function buildRebuildAbortNotice(p: { step: string; detail: string; reason: string }): string {
  return t('notice.rebuild.aborted', { step: p.step, detail: p.detail, reason: p.reason });
}

/** Push a message down the fork IPC channel. Best-effort: the child may be mid-exit. */
function notifyChild(msg: DaemonToChildMessage): void {
  if (!child || !child.connected) return;
  try { child.send(msg); } catch { /* child went away — the log line still records it */ }
}

/** Tell the child to stop admitting new turns (or to resume). Sent on every phase change so the
 *  child's hold, which expires on its own, keeps being renewed for as long as the pipeline runs.
 *  A turn admitted after this point would be spawned into a process that is about to be SIGTERMed:
 *  its CLI child outlives the app that owns its stdout, so the answer is written to a pipe nobody
 *  is reading and the turn never completes. */
function holdChildTurns(hold: boolean, phase: string | null, reason: string | null): void {
  notifyChild({ type: 'rebuild-hold', hold, phase, reason });
}

/** Which published states close the child's turn gate.
 *
 *  Only the two steps that touch the running process: `install` overwrites the files app.js loaded,
 *  `restart` kills it. The build steps before them read the repo and write `dist/` — a turn running
 *  during those is in no danger, and refusing it would be worse than useless: a refused waitpoint
 *  wake or background-agent result is dropped work, not delayed work (2026-09-21). Those two steps
 *  are only entered when app.ts is idle anyway, so the gate exists for the tick-level race — a
 *  message landing between the idle check and the SIGTERM.
 *
 *  A queued restart that holds (see `queueRestart`) holds regardless of the record: the install is
 *  over, but a turn would run on replaced files in a process that is still going to be replaced. */
export function rebuildHoldsTurns(
  progress: Pick<RebuildProgress, 'status' | 'current'> | null,
  queuedRestartHolds: boolean,
): boolean {
  if (queuedRestartHolds) return true;
  if (!progress || progress.status !== 'running') return false;
  return progress.current === 'install' || progress.current === 'restart';
}

/** A restart parked until the app goes idle, and whether new turns wait with it. */
export interface QueuedRestart {
  reason: string;
  holdsTurns: boolean;
}

/**
 * Park a restart for the next idle transition. It waits for real work rather than refusing it: an
 * .env edit or a manual trigger lets new turns in until the app goes idle, because a refused turn
 * is dropped work, not delayed work. Only a restart owed after an install holds them — the files
 * the running app loaded are already replaced — and a later request cannot lift that hold.
 */
export function queueRestart(current: QueuedRestart | null, reason: string, afterInstall: boolean): QueuedRestart {
  return { reason, holdsTurns: afterInstall || (current?.holdsTurns ?? false) };
}

/** Publish pipeline state: keep it in memory, on disk for `system.daemonStatus`, and in the child's
 *  turn gate. One function so a phase can never reach one reader and not the others. */
function setRebuildProgress(next: RebuildProgress): void {
  rebuildProgress = next;
  writeRebuildProgress(next);
  const queuedRestartHolds = pendingRestart?.holdsTurns ?? false;
  holdChildTurns(
    rebuildHoldsTurns(next, queuedRestartHolds),
    next.current ?? (queuedRestartHolds ? 'restart' : null),
    next.reason,
  );
}

/** Workspace packages present in this process's source checkout. */
function rebuildDirs(): SourceRebuildOptions['dirs'] {
  return {
    repoDir: CORTEX_REPO,
    uiContractDir: UI_CONTRACT_DIR && existsSync(UI_CONTRACT_DIR) ? UI_CONTRACT_DIR : null,
    webDir: WEB_DIR && existsSync(WEB_DIR) ? WEB_DIR : null,
  };
}

/** The pipeline's last step, with the progress record closed out according to what restart() did. */
async function restartForRebuild(reason: string): Promise<void> {
  updateRebuildProgress((progress) => startRebuildStep(progress, 'restart'));
  const outcome = await restart(`src rebuild: ${reason}`, { afterInstall: true });
  updateRebuildProgress((progress) => (outcome === 'restarted'
    ? settleRebuildProgress(finishRebuildStep(progress, 'restart', 'done'), 'succeeded')
    : settleRebuildProgress(
      finishRebuildStep(progress, 'restart', 'skipped', 'app.ts busy'),
      'deferred',
      'Build and install succeeded; the restart is queued until app.ts goes idle.',
    )));
}

/** Advance the published progress, if a pipeline is being tracked at all. */
function updateRebuildProgress(patch: (progress: RebuildProgress) => RebuildProgress): void {
  if (!rebuildProgress) return;
  setRebuildProgress(patch(rebuildProgress));
}

/** Map an abort's step label onto the published step vocabulary. `tgz cleanup` and `pack` are
 *  phases of the same install step from the reader's point of view. Build steps are already
 *  marked by the lane that ran them. */
function progressStepFor(label: string): RebuildStepName | null {
  if (label === 'bundle') return 'bundle';
  if (label === 'install' || label === 'pack' || label === 'tgz cleanup') return 'install';
  return null;
}

/** Single exit point for every pipeline abort: log it, mark the step failed, tell the operator. */
function abortRebuild(step: string, detail: string, reason: string): void {
  // The daemon never runs the preferences wiring app.ts does, so pick up the operator's current
  // language here (same precedence as app.ts: CORTEX_LANG, then the persisted preference).
  setLocale(process.env.CORTEX_LANG ? normalizeLocale(process.env.CORTEX_LANG) : loadLang());
  const text = buildRebuildAbortNotice({ step, detail, reason });
  log.error(text);
  const failed = progressStepFor(step);
  updateRebuildProgress((progress) => settleRebuildProgress(
    failed ? finishRebuildStep(progress, failed, 'failed', detail) : progress,
    'aborted',
    text,
  ));
  notifyChild({ type: 'rebuild-aborted', text });
}

/** First idle gate and serialization remain supervisor-owned. */
function beginRebuild(reason: string): boolean {
  if (childBusy || rebuilding) {
    log.info(`Rebuild deferred (${childBusy ? 'app.ts busy' : 'already rebuilding'}): ${reason}`);
    pendingRebuild = reason;
    return false;
  }
  if (!CORTEX_REPO) {
    log.error(`Rebuild requested but CORTEX_REPO unset — ignoring: ${reason}`);
    return false;
  }
  rebuilding = true;
  return true;
}

/** A turn may start during build/staging. Discard the stage and retry on idle, without a hold. */
function deferRebuildInstall(reason: string): boolean {
  if (!childBusy) return false;
  log.info(`Rebuild install deferred (app.ts busy): ${reason} — retrying when app.ts goes idle`);
  pendingRebuild = reason;
  updateRebuildProgress((progress) => settleRebuildProgress(
    progress, 'deferred', 'Build finished; install and restart wait for app.ts to go idle.',
  ));
  return true;
}

function sourceRebuildOptions(reason: string): SourceRebuildOptions {
  return {
    dirs: rebuildDirs(), installRoot: INSTALL_ROOT, bundle: REBUILD_BUNDLE, log,
    run: (cmd, args, opts) => spawnRebuildCommand(cmd, args, opts, log),
    update: updateRebuildProgress,
    abort: (step, detail) => abortRebuild(step, detail, reason),
    deferInstall: () => deferRebuildInstall(reason),
    restart: () => restartForRebuild(reason),
  };
}

async function runRebuildPipeline(reason: string): Promise<void> {
  if (!beginRebuild(reason)) return;
  let awaitingIdle = false;
  try {
    log.info(`Rebuild pipeline starting: ${reason}`);
    setRebuildProgress(planRebuildProgress({
      reason, names: planRebuildStepNames(rebuildDirs(), REBUILD_BUNDLE), daemonPid: process.pid,
    }));
    awaitingIdle = await runSourceRebuild(sourceRebuildOptions(reason)) === 'deferred';
  } finally {
    finishTrackedRebuild(awaitingIdle);
  }
}

function finishTrackedRebuild(awaitingIdle: boolean): void {
  if (rebuildProgress?.status === 'running') {
    setRebuildProgress(settleRebuildProgress(rebuildProgress, 'aborted', 'pipeline ended without restarting app.ts'));
  }
  rebuildProgress = null;
  rebuilding = false;
  // Preserve the existing queued-trigger loop, except an idle deferral must wait for real work.
  if (pendingRebuild && !awaitingIdle) {
    const next = pendingRebuild;
    pendingRebuild = null;
    log.info(`Consuming queued rebuild: ${next}`);
    debouncedRebuild(next);
  }
}

// --- Graceful Shutdown ---
function closeWatchMonitors(): void {
  for (const monitor of watchMonitors.splice(0)) monitor.close();
}

function setupShutdown() {
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, shutting down...`);
    cancelPendingTimers();
    closeWatchMonitors();
    await stopChild();
    log.info('Daemon stopped.');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function acquireSingletonLock() {
  const result = tryAcquireSingletonLock(DAEMON_PID_FILE);
  if (result.acquired) {
    // Stale lock — previous daemon died without cleanup
    if (result.stale) log.info(`Removed stale PID file and reclaimed lock for PID ${process.pid}`);
    return;
  }
  log.error(
    `Another Cortex daemon is already running (PID ${result.holderPid}, lockfile ${DAEMON_PID_FILE}).\n` +
    `         Refusing to start a second instance — its app.ts already serves this home on its main port (CORTEX_UI_PORT).\n` +
    `         To restart the running daemon: \`touch agent-server/.restart\` (hot reload), or send SIGTERM to PID ${result.holderPid} and rerun.`
  );
  process.exit(1);
}

function releaseSingletonLock() {
  releaseLock(DAEMON_PID_FILE);
  try {
    if (existsSync(DAEMON_CHILD_PID_FILE)) unlinkSync(DAEMON_CHILD_PID_FILE);
  } catch {}
}

function setupProcessErrorHandlers(): void {
  // Prevent log failures from recursively re-entering the process error handlers.
  let handlingError = false;
  const report = (kind: string, detail: unknown) => {
    if (handlingError) return;
    handlingError = true;
    try { log.error(`${kind}: ${String(detail)}`); } catch {
      // The logger may itself fail on a broken stderr; avoid recursive handling.
    } finally {
      handlingError = false;
    }
  };
  process.on('uncaughtException', error => {
    report('uncaughtException', error?.stack ?? error);
    captureProcessCrash('daemon', 'uncaughtException', error);
  });
  process.on('unhandledRejection', reason => {
    report('unhandledRejection', reason instanceof Error ? reason.stack : reason);
    captureProcessCrash('daemon', 'unhandledRejection', reason);
  });
}

function main() {
  setupProcessErrorHandlers();
  acquireSingletonLock();
  process.on('exit', releaseSingletonLock);
  log.info('Cortex Daemon starting...');
  ensureOwnBinsOnPath();
  setupShutdown();
  startChild();
  watchMonitors = setupWatchers();
}

if (isMainModule(import.meta.url)) {
  main();
}
