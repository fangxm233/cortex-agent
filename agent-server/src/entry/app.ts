import { mkdirSync } from 'fs';
import * as path from 'path';
import { extractTuiAdapter } from '@platform/index.js';
import type { PlatformAdapter } from '@platform/index.js';
// Gate for the in-core Web UI transport: static import is @trpc-free (node builtins + an erased
// type only); the transport (which pulls @trpc/server + jose) is dynamic-imported inside the gate,
// gated on CORTEX_UI_HTTP, so it stays runtime-lazy for Slack/TUI-only installs.
import { createUiHttpIfEnabled } from '@entry/ui-http-gate.js';
import { createMainServer, listenOrExit, startClientHub } from '@entry/main-http-wiring.js';
import { startClientHotReloadJob, startStoreArchiveJob } from '@entry/boot-jobs.js';
import { createHotReloadingAdapter } from '@entry/admin-channel-hot-reload.js';
import { WORKSPACE_DIR, CONFIG_DIR, DATA_DIR, STORE_DIR } from '@core/paths.js';
import { loadRuntimeDotenv } from '@core/runtime-env.js';
import { migrateEnvToSettings } from '@core/settings-migration.js';
import { tryAcquireSingletonLock, releaseSingletonLock } from '@core/singleton-lock.js';
import { engines } from '@domain/runs/engines.js';
import { createWebhookHandler } from '@orch/routing/webhook.js';
import * as executionRegistry from '@domain/executions/registry.js';
import { initHookBridge, setOnStale } from '@orch/routing/hook-bridge.js';
import { interactionRecords } from '@orch/interactions/interaction-records.js';
import * as askUserQuestion from '@orch/interactions/ask-user-question.js';
import { registerCommands } from '@orch/routing/commands/index.js';
import { buildAuthRequiredLoginAction } from '@orch/routing/commands/login-notice.js';
import { usageResetNoticeActions } from '@orch/routing/commands/usage-reset.js';
import { recoverWaitpoints, startWaitpointSweep } from '../orchestration/waitpoint-sweep.js';
import { startMonitorLoop, stopMonitorsForSessions } from '../orchestration/monitor-service.js';
import { startCacheKeepWarm } from '../orchestration/cache-keep-warm.js';
import { startClaudeWindowWarmup } from '../orchestration/claude-window-warmup.js';
import { projectStore } from '@domain/projects/index.js';
import { sendStartupDmIfConfigured } from './startup-notify.js';
import { installSigtermShutdown, type ShutdownHandles } from './shutdown.js';
import {
  installEarlyTelemetry, installTelemetryCollectors, startTelemetryService, telemetryEventLoopObserver,
} from './telemetry-wiring.js';
import { markBootPhase, recordStartup } from '@domain/telemetry/usage.js';
import { captureProcessCrash } from '@domain/telemetry/crash.js';
import { recordMigrationFailure } from '@domain/telemetry/upgrade.js';
import { buildUiService } from './ui-service-wiring.js';
import { startPlatformAdapters } from './platform-connect.js';
import { subscribeDaemonNotices } from './daemon-notice.js';
import { prewarmPiSdk } from '@core/pi-sdk.js';
import { startAllRemoteClients, releaseUnregisteredDevices } from '@domain/remote/client-lifecycle.js';
import { initClientHotReload } from '@domain/remote/client-hot-reload.js';
import { createServerUpdateCoordinator } from '@domain/system/server-update-check.js';
import { emitSystemNotice } from '@domain/system/system-notice.js';
import { conversationLedger } from '@store/conversation-ledger-repo.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import { executionRepo } from '@store/execution-repo.js';
import { initializeProductionAttemptIdentity } from '@domain/benchmark/production-attempt-identity.js';
import { DEFAULT_ENVIRONMENTS_DIR, ENVIRONMENTS_DIR, getEnvironmentRevision, loadEnvironments, mergeDefaultEnvironments, startEnvironmentWatcher } from '@domain/agents/environments/index.js';
import { startMemoryWatcher } from '@domain/memory/watcher.js';
import { defaultClaudeModel } from '@domain/agents/index.js';
import { dropRoutingEnv } from '@domain/auth/anthropic-env.js';
import { createEditHandler } from '@orch/routing/edit-handler.js';
import { setLocale, normalizeLocale } from '@core/i18n.js';
import { loadLang } from '@domain/system/preferences.js';

// Extracted modules
import { ensureMcpConfig, shouldSyncManagedStartupAssets } from './startup-helpers.js';
import { createLogger } from '@core/log.js';
import { captureAuthTokensForRuntime, ensureAuthTokens } from '@core/auth.js';
import { runRegistry } from '@core/run-registry.js';
import { sessionHolds } from '@core/session-holds.js';
import { getSettings, onSettingsChange } from '@core/settings.js';
import { buildSessionRetentionLiveness } from '@orch/session-retention-liveness.js';
import { planApprovals } from '@orch/interactions/plan-approvals.js';
import { busyTracker } from '@orch/busy-tracker.js';
import { buildExecutionStatusReport } from '@orch/status-helpers.js';
import { reprocessMessage } from '@orch/edit-retry.js';
import { configureScheduledJobs, initAuthExpiryScan, createScheduler } from '@domain/scheduling/runner.js';
import { startBuiltinJobs } from '@domain/scheduling/builtin-jobs.js';
import { migrateBuiltinJobSchedules } from '@domain/scheduling/builtin-job-migration.js';
import { registerInteractionHandlers, initInteractionHandlers } from '@orch/interactions/interaction-handlers.js';
import { CommandActionRouter } from '@orch/interactions/command-action-router.js';
import { createUpdatePrompt } from '@orch/interactions/update-prompt.js';
import { createUiUpdatePrompt } from '@orch/interactions/ui-update-prompt.js';
import { registerMessageHandler } from '@orch/routing/message-router.js';
import {
  initRateLimitThrottle, setRateLimitNoticeActions, RATE_LIMIT_CLEAR_ACTION_ID,
} from '@domain/costs/rate-limit-throttle.js';
import { initResumeRegistry, getResumeCount, pendingDirectTrackSessionIds } from '@domain/costs/resume-registry.js';
import { usageService } from '@domain/costs/usage-service.js';
import {
  dispatchPendingResumes,
  registerResumeWakeOnAgentSettle,
} from '../orchestration/resume-dispatcher.js';
import { providerStateRepo } from '@store/provider-state-repo.js';
import { initQuotaAdmission, flushQuotaAdmission } from '@domain/costs/quota-admission.js';
import { initQuotaStop, refreshQuotaStop } from '@domain/costs/quota-stop.js';
import { initQuotaOverrides, flushQuotaOverrides } from '@domain/costs/quota-overrides.js';
import { releaseQuotaByKey } from '@domain/costs/quota-gate.js';
import { registerFlushable } from '@core/json-repository.js';
import { deferredDeliveries } from '@orch/deferred-delivery.js';
import { publishDeliveryUncertain } from '@orch/quota-delivery-notices.js';
import { runMigrations, migrateAistatusConfigLocation } from '@store/version-migrations.js';
import { reloadAgentState } from '@domain/agents/config.js';
import { loadHookRegistry, type HookEntry } from '@store/hook-registry.js';
import { emitCortexEvent, initHookBus } from '@core/hook-bus.js';
import { CORTEX_VERSION } from '@core/version.js';
import { getModelsConfigRevision, MODELS_FILE, modelsRepo, startModelsWatcher, setAdminNotifier as setModelsNotifier } from '@store/models-repo.js';
import { startBoardWatcher } from '@domain/boards/board-watcher.js';
import { sessionStore } from '@store/session-registry-repo.js';
import { retentionCandidateRepo } from '@store/retention-candidate-repo.js';
import { runSessionRetentionSweep, type RetentionLivenessSnapshot } from '@domain/sessions/session-retention.js';
import { cancelWaitpointsForSessions } from '@domain/waitpoints/service.js';
import { pruneInboundAttachments } from '@orch/attachments-store.js';
import { seedClaudeUserSettings, syncClaudeAiSkillsSync, syncClaudeUserCleanupPeriodDays } from '@domain/auth/claude-user-settings.js';
import { forgetDeletedSessions, sessionFilePaths } from '@orch/session-deletion.js';
import { initDiskMonitor } from '@domain/monitor/disk-monitor.js';
import { startEventLoopMonitor } from '@domain/monitor/event-loop-monitor.js';
import { loadMachinesFromFile, startMachineRegistryWatcher, setAdminNotifier as setMachineNotifier, setMachineReloadListener } from '@domain/remote/machine-registry.js';
import { EventBus, createEventLogger } from '@events/index.js';
import { registerHookBridgeSubscribers } from '@orch/routing/hook-bridge-subscribers.js';
import { flushTeamOutbox, installTeamDelivery } from '@orch/team-delivery.js';
import { ensurePIAgentDirs } from '../agent-adapter/pi/agent-dir.js';
import { initOutboundQueue, getOutboundQueue, durablePost } from '@store/outbound-queue.js';
import { activeClaudeCaptureRegistry } from '../agent-adapter/claude/active-capture-registry.js';
import { deliverToSession } from '@orch/session-gateway.js';
import { setOrchestrationRuntime } from '@orch/runtime.js';
import { startBackgroundSubagent, stopBackgroundSubagent } from '@orch/pi-background-subagent.js';
import { setPiBackgroundSubagentBridge } from '@domain/runs/adapters.js';
import { resolveConfiguredDefaultRun } from '@domain/runs/config-resolver.js';
import { compactActiveSessionContext } from '../orchestration/session-compact.js';
import { recoverPendingInjections } from '../orchestration/pending-injection-recovery.js';
import { createTuiSessionService } from '@domain/tui-session/index.js';
import { enqueue, conduitQueues } from '@orch/conduit-queue.js';
import { initAuthEvents } from '@domain/auth/auth-events.js';
import { registerAuthWatch } from '@domain/auth/auth-watch.js';
import { onLoginSuccess } from '@domain/auth/login-flow.js';
import { seedModelsFromCatalog } from '@domain/models/seed.js';
import { createSessionRetentionController } from '@orch/session-retention-controller.js';
import { ensureOwnBinsOnPath } from '@domain/system/own-bin-path.js';
import { defaultTerminalCliContext, syncTerminalCli } from '@domain/system/terminal-cli/index.js';

// Static imports are evaluated before this line, so this is how long module loading took.
const importsMs = Math.round(performance.now());

loadRuntimeDotenv(path.join(CONFIG_DIR, '.env'));
ensureOwnBinsOnPath();
await migrateEnvToSettings();

// Ensure the WebSocket + webhook bearer tokens exist before either server starts. Generates
// and persists them to .env on first run (fail-closed auth — see core/auth.ts). Must run after
// runtime dotenv loading so pre-existing tokens are honored, before either server starts.
ensureAuthTokens();
if (!shouldSyncManagedStartupAssets()) {
  captureAuthTokensForRuntime({ scrubEnv: true });
}

// The "daemon's Claude model" PI's subagent catalog and the MCP tool context read.
process.env.CORTEX_CLAUDE_MODEL = defaultClaudeModel();

// Resolve the UI language for all system-generated user-facing text. Precedence:
// CORTEX_LANG env (escape hatch, now that .env is loaded) > config/preferences.json > 'en'.
// The !lang command switches this live at runtime via setLocale().
setLocale(process.env.CORTEX_LANG ? normalizeLocale(process.env.CORTEX_LANG) : loadLang());

const log = createLogger('app');

async function retentionLiveness(): Promise<RetentionLivenessSnapshot> {
  const retained = await deferredDeliveries.repo.retainedTargets();
  const snapshot = buildSessionRetentionLiveness({
    runningExecutions: runRegistry,
    bgHeldSessions: sessionHolds,
    interactionRecords,
    pendingDirectResumeSessionIds: [...pendingDirectTrackSessionIds(), ...retained.map(target => target.sessionId)],
    activeClaudeCapturePaths: activeClaudeCaptureRegistry.listPaths(),
    activeClaudeCapturePairs: activeClaudeCaptureRegistry.listPairs(),
  });
  snapshot.protectedBackendSessionIds.push(...retained.flatMap(target => target.backendSessionId ? [target.backendSessionId] : []));
  return snapshot;
}

async function runRetentionSweep(retentionDays: number, signal: AbortSignal): Promise<void> {
  const startedAt = Date.now();
  const result = await runSessionRetentionSweep({
    retentionDays,
    signal,
    registry: sessionStore,
    historyRepo: conversationHistory,
    candidateRepo: retentionCandidateRepo,
    cancelWaitpoints: async (sessionIds) => {
      await cancelWaitpointsForSessions(sessionIds);
      await stopMonitorsForSessions(sessionIds);
    },
    forgetSessions: forgetDeletedSessions,
    liveness: await retentionLiveness(),
    paths: sessionFilePaths(),
    syncClaudeUserCleanupPeriodDays,
  });
  // Inbound platform attachments are read during the turn they arrive on; nothing links to them
  // afterwards, and before this sweep existed they accumulated in the workspace forever.
  const attachmentsPruned = result.stopped ? 0 : await pruneInboundAttachments(retentionDays);
  log.info(`Retention sweep${result.stopped ? ' stopped early' : ''}: registry=${result.registryCommitted} history=${result.historyOrphanDeleted} pi=${result.piOrphanDeleted} capture=${result.claudeCaptureDeleted} toolImages=${result.toolImagesDeleted} attachments=${attachmentsPruned} errors=${result.errors.length} in ${Date.now() - startedAt}ms`);
}

/** Deferred past startup: the first Windows install calls PowerShell synchronously. */
function syncTerminalCommand(): void {
  setTimeout(() => {
    try {
      const result = syncTerminalCli(defaultTerminalCliContext(DATA_DIR));
      if (result.files.length) log.info(`Terminal command ${result.action}: ${result.files.join(', ')}`);
    } catch (error) {
      log.warn(`Terminal command setup failed; retrying at next start: ${(error as Error).message}`);
    }
  }, 0);
}

const retentionController = createSessionRetentionController({
  getRetentionDays: () => getSettings().sessionRetentionDays,
  onSettingsChange,
  runSweep: runRetentionSweep,
  onError: (error) => log.error(`Retention sweep failed: ${error.message}`),
});

function initConfiguredHooks(): void {
  let entries: HookEntry[] = [];
  try {
    entries = loadHookRegistry();
  } catch (error) {
    log.error(`Startup: hook registry load failed: ${(error as Error).message}`);
  }
  initHookBus({ entries });
  const enabled = entries.filter((entry) => entry.enabled !== false);
  const ccCount = enabled.filter((entry) => entry.event.startsWith('cc:')).length;
  const cortexCount = enabled.filter((entry) => entry.event.startsWith('cortex:')).length;
  log.info(`Startup: mounted ${enabled.length} hooks (${ccCount} cc / ${cortexCount} cortex)`);
}

/** Preload the PI SDK at boot when the default or any favorite uses it, so the first PI session of this
 *  process does not wait out its multi-second module import. */
function prewarmPiBackend(): void {
  try {
    const models = modelsRepo.readIfPresent();
    const usesPi = models?.default?.backend === 'pi' || models?.favorites?.some(ref => ref.backend === 'pi');
    if (usesPi) prewarmPiSdk();
  } catch (error) {
    log.warn(`Startup: PI preload skipped (models unreadable): ${(error as Error).message}`);
  }
}

// --- Singleton lock ---
// app.js owns this home's main port (CORTEX_UI_PORT); a second instance on the same home would
// fail to bind it. The daemon's own daemon.pid lock only guards the supervisor
// layer and does nothing for `cortex start` (which forks app.js directly, bypassing the
// daemon). Acquire our own app.pid lock here, as early as possible, to fail fast before
// any heavy initialization or port binding. Stale locks (previous owner SIGKILL'd / crashed,
// its pid possibly reused since) are reclaimed automatically. Released on process exit (covers SIGTERM→exit(0) and Ctrl+C).
const APP_PID_FILE = path.join(STORE_DIR, 'app.pid');
const appLock = tryAcquireSingletonLock(APP_PID_FILE);
if (appLock.acquired) {
  if (appLock.stale) log.info(`Reclaimed stale app.pid lock for PID ${process.pid}`);
} else {
  log.error(
    `Another Cortex app.js is already running (PID ${appLock.holderPid}, lockfile ${APP_PID_FILE}).\n` +
    `         Refusing to start a second instance — it already serves this home and holds its main port (CORTEX_UI_PORT).\n` +
    `         Inspect with \`cortex daemon status\`, or stop the running instance before retrying.`,
  );
  process.exit(1);
}
process.on('exit', () => releaseSingletonLock(APP_PID_FILE));

// Error digest, the crash the daemon just recovered from, and upgrade confirmation: before the
// migrations, so their failures are counted too.
installEarlyTelemetry();

// Cross-file migrations must finish before adapters, ports, and background services
// become externally visible. Provider-state extraction runs before schedule cleanup.
await runMigrations({ onMigrationFailure: recordMigrationFailure });
markBootPhase('migrations');
// A migration may add settings to .env (the port an older install was reached on); pick up the
// keys it added before anything reads them.
loadRuntimeDotenv(path.join(CONFIG_DIR, '.env'));
// Routing credentials live in connections, resolved per spawn: none stay in this process's env.
// After migrations, which may have moved a key found here into a connection, and after .env, which
// may still name one when that migration could not run.
dropRoutingEnv();
// The one HTTP server: Web UI, webhook routes, cortex-client and TUI sockets. Each part is mounted
// as it starts; the port is bound with the UI below.
const main = createMainServer();
reloadAgentState();
await migrateBuiltinJobSchedules();
// Before any Claude spawn: a fresh Cortex Claude config dir takes its model/effort/context
// settings over from the terminal's once, so the first sessions behave as they did before.
await seedClaudeUserSettings().catch((error: Error) => log.warn(`Claude settings seed failed: ${error.message}`));
// The claude.ai skill-sync switch lives in Claude's settings; mirror it now and on every change.
const applyClaudeAiSkillsSync = (): Promise<void> => syncClaudeAiSkillsSync(getSettings().claudeAiSkillsSync)
  .then(() => undefined, (error: Error) => log.warn(`Claude skill-sync setting failed: ${error.message}`));
await applyClaudeAiSkillsSync();
onSettingsChange((keys) => { if (keys.includes('claudeAiSkillsSync')) void applyClaudeAiSkillsSync(); });

// --- Crash safety net ---
// A single failed outbound post while handling an inbound message must never take
// down the whole server. Detached per-conduit queue work (conduit-queue.ts) and
// platform-adapter callbacks can reject without an observer; without these
// handlers an unhandled rejection terminates the process (exit code 1). Log the
// full stack and keep running. Mirrors the daemon's own guards (daemon.ts).
// Re-entrancy guard prevents an infinite loop if log.error() itself throws.
let _inExceptionHandler = false;
process.on('unhandledRejection', (reason) => {
  if (_inExceptionHandler) return;
  _inExceptionHandler = true;
  try {
    log.error(`unhandledRejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
    captureProcessCrash('server', 'unhandledRejection', reason);
  } catch { /* swallow secondary failure */ } finally {
    _inExceptionHandler = false;
  }
});
process.on('uncaughtException', (err) => {
  if (_inExceptionHandler) return;
  _inExceptionHandler = true;
  try {
    log.error(`uncaughtException: ${err?.stack ?? err}`);
    captureProcessCrash('server', 'uncaughtException', err);
  } catch { /* swallow secondary failure */ } finally {
    _inExceptionHandler = false;
  }
});

// --- EventBus + logger ---
const bus = new EventBus();
createEventLogger(bus);
installTelemetryCollectors(bus);
initAuthEvents(bus);
// A login only becomes useful once the models it unlocks are in the picker. Seed them from the
// model catalog whenever a login lands, so a user who authenticates from the workbench gets usable
// models without a terminal. Merge-aware and non-throwing (see domain/models/seed.ts) — the
// existing default and favorites are never overwritten.
onLoginSuccess((event) => {
  if (event.authType === 'oauth') {
    void usageService.signIn(event.provider, event.connection)
      .catch((error: unknown) => log.warn(`showing ${event.provider} subscription usage failed:`, error));
  }
  void seedModelsFromCatalog({ backends: [event.backend] }).then((result) => {
    if (!result.configured && result.reason !== 'no-routes') {
      log.warn(`Model seeding after ${event.backend} login did not complete: ${result.reason}`);
    }
  });
});
initHookBridge(bus); // S5: wire hook-bridge to publish ask-user.requested / plan.submitted
interactionRecords.init({ history: conversationHistory, bus }); // web-interactions-redesign: persistent interaction entities
// TTL expiry: mark the web interaction entity expired + clean the live resolver maps, so every
// connected client sees the card gray out (the entity resolve broadcasts session.interaction).
setOnStale((requestId, channel) => {
  if (!channel.startsWith('web:')) return;
  void interactionRecords.resolve({ id: requestId, status: 'expired', resolvedVia: 'timeout' });
  planApprovals.reject(requestId);
  askUserQuestion.deleteGroupByHookRequestId(requestId);
});
runRegistry.setBus(bus);   // S6-A: wire lifecycle events
// Web bg-hold snapshot: mirror every session.status event into the bg-held registry so
// sessions.list can serve the held state as a queryable snapshot (snapshot + delta).
bus.subscribe('session.status', (e) => sessionHolds.onSessionStatus(e));
planApprovals.setBus(bus);  // S6-A: wire plan.approved events
busyTracker.setBus(bus);    // S6-C: wire busy/idle IPC through event bus
initInteractionHandlers(bus); // BLK-1: wire ask-user.answered publisher

mkdirSync(WORKSPACE_DIR, { recursive: true });
ensurePIAgentDirs();

// --- Load machine registry (must happen before any module that uses getMachineRegistry()) ---
loadMachinesFromFile();
startMachineRegistryWatcher();

// --- Create platform adapter (replaces direct Slack App instantiation) ---
const adapter: PlatformAdapter = createHotReloadingAdapter();
// The one orchestration seam: orchestration reaches outward through an adapter and a bus it
// cannot construct, and is entered from places (a webhook, a scheduled job, a background run
// settling hours later) that hold neither. Everything under `orchestration/` reads them from
// here; the scheduled-jobs context below stays, but only for `domain/scheduling`'s own jobs.
setOrchestrationRuntime({ adapter, bus });
registerResumeWakeOnAgentSettle(bus, adapter);

// Wire injected dependencies into the TUI gateway before start() so it can
// resolve sessions during its own start()/handshake lifecycle.
const tuiGateway = extractTuiAdapter(adapter);
if (tuiGateway) {
  // Session lifecycle service (transport-agnostic; gateway delegates handshake/switch to it).
  tuiGateway.setSessionService(createTuiSessionService({ sessionStore, conversationLedger, conversationHistory }));
  // Conduit-queue port — MUST wrap the shared @orch/conduit-queue singletons so TUI message
  // work serializes with the rest of the pipeline on the same conduit key.
  tuiGateway.setConduitQueue({ enqueue, remove: (id) => conduitQueues.delete(id) });
  // Conduit resolver inversion: the registry's channel lookup resolves ephemeral TUI conduits
  // via the gateway's in-memory state (previously the gateway imported the store directly).
  sessionStore.registerConduitResolver((conduitId) => tuiGateway.lookupConduit(conduitId)?.sessionId ?? null);
  main.server.mountTui((req, socket, head) => tuiGateway.handleUpgrade(req, socket, head));
}

// --- Wire hot-reload admin notifiers ---
const notifyAdmin = (text: string) => {
  void emitSystemNotice(adapter, { text });
};
setModelsNotifier(notifyAdmin);
setMachineNotifier(notifyAdmin);
setMachineReloadListener(() => {
  void releaseUnregisteredDevices().catch((e) => log.error(`Releasing removed machines failed: ${(e as Error).message}`));
});

// --- Init outbound message queue (WAL-based, survives restarts) ---
const oq = initOutboundQueue(adapter);

// --- Init extracted modules ---
configureScheduledJobs({
  adapter,
  bus,
  notify: async (destination, text) => {
    const queue = getOutboundQueue();
    if (queue) { await durablePost(queue, adapter, destination, { text }); }
    else { await adapter.postMessage(destination, { text }); }
  },
  deliverScheduledTurn: ({ channel, text }) => deliverToSession({
    channel, text, origin: 'scheduled', tag: 'sched', adapter, deliveryId: `scheduled:${channel}`,
  }),
});
registerAuthWatch(bus, adapter, {
  buildPlatformAction: buildAuthRequiredLoginAction,
});
initAuthExpiryScan(buildAuthRequiredLoginAction);
const scheduler = createScheduler();
scheduler.setAdminNotifier(notifyAdmin);
// Rate-limit resume registry + throttle are initialized later, inside main(), as one ordered
// awaited sequence (initRateLimitRecovery).
initDiskMonitor(adapter);
// Agent sessions run in this process, so a stalled loop degrades all of them at once.
startEventLoopMonitor({ onReading: telemetryEventLoopObserver });

const commandRouter = new CommandActionRouter();

const dispatchCommand = registerCommands({
  scheduler,
  getExecutionStatusReport: buildExecutionStatusReport,
  compactSessionByChannel: compactActiveSessionContext,
  commandRouter,
  // `!lang` and the Web appearance toggle write the same knob; this lets a chat-side switch reach
  // every open SPA, which re-reads config.get on the event instead of holding a stale toggle.
  onLangChanged: () => bus.publish({ type: 'config.changed', section: 'preferences' }),
});

// DR-0013: wire Slack update prompt BEFORE bindToAdapter (router has no unregister API)
// The SPA dialog is the prompt users actually see; the chat-message prompt stays wired as the
// fallback createUiUpdatePrompt hands the question to when nobody answers the dialog in time
// (Slack/Feishu/headless installs have no SPA open).
const chatUpdatePrompt = createUpdatePrompt(adapter, commandRouter);
const updatePrompt = createUiUpdatePrompt(chatUpdatePrompt);
const serverUpdateCoordinator = createServerUpdateCoordinator({
  prompt: updatePrompt,
  // An agreed update installs only while no turn runs — the same idle the daemon restarts on.
  idle: { isIdle: () => busyTracker.count === 0, onIdle: (listener) => busyTracker.onIdle(listener) },
});

// Bind command action handlers (buttons, modals) to the platform adapter
commandRouter.bindToAdapter(adapter);

const handleMessageEdit = createEditHandler({
  activeAgents: runRegistry,
  reprocessMessage,
  // Both backends pool their subprocess per channel, and an alive pooled process keeps the
  // conversation history in memory — it would ignore the rolled-back JSONL on disk. Close it
  // here so the next runAgent spawns a fresh process against the rewound transcript. The close
  // is backend-neutral and a no-op for a key with no live session.
  closePooledSession: (channel) => { void engines.close(channel); },
});

// --- Register interaction handlers ---
registerInteractionHandlers(adapter);

// --- Register message handler ---
registerMessageHandler(adapter, { dispatchCommand, handleMessageEdit });

// --- Graceful shutdown ---
// Boot fills in the platform connections, the HTTP server and the models watcher as it starts them.
const shutdownHandles: ShutdownHandles = {
  bus, outboundQueue: oq, scheduler, retention: retentionController,
};
installSigtermShutdown(shutdownHandles);

// --- Start ---
let quotaRecoveryReady = false;
(async () => {
  const syncManagedAssets = shouldSyncManagedStartupAssets();
  if (syncManagedAssets) ensureMcpConfig();
  // Migrate old aistatus config from wrong location (CORTEX_HOME/config) to correct location (~/.aistatus)
  await migrateAistatusConfigLocation(DATA_DIR);
  initConfiguredHooks();
  executionRepo.load();
  // An in-process execution dies with the server, so stale it immediately — otherwise a
  // 'running' dispatch record poisons a dispatch concurrency slot until the reconciler's next tick.
  await executionRegistry.markMissingRunningExecutionsStale();
  markBootPhase('executions');

  // Hydrate hard latches before any recovered callback, platform input or maintenance can run.
  registerFlushable({ flush: flushQuotaAdmission });
  registerFlushable({ flush: flushQuotaOverrides });
  await initQuotaOverrides({
    persistence: { load: () => providerStateRepo.getQuotaOverrides(), save: (items) => providerStateRepo.setQuotaOverrides(items) },
    onChange: () => { if (quotaRecoveryReady) bus.publish({ type: 'rate-limit.changed' }); },
  });
  await initQuotaAdmission({ onChange: () => {
    if (quotaRecoveryReady) bus.publish({ type: 'rate-limit.changed' });
  } });
  await deferredDeliveries.repo.recoverClaims();
  await deferredDeliveries.notifyUncertain(publishDeliveryUncertain);

  // A server restart closes every in-process injection window. Commit any durable orphan before
  // the UI transport starts so the first transcript snapshot cannot expose a forever-pending row.
  const recoveredPending = await recoverPendingInjections().catch((error) => {
    log.error(`recoverPendingInjections failed: ${(error as Error).message}`);
    return 0;
  });
  if (recoveredPending > 0) log.info(`Recovered ${recoveredPending} pending injected message(s)`);

  // A waitpoint that fired moments before shutdown has its wake still pending on disk, and the
  // signal spool may hold files written while the daemon was down. Reconcile both before anything
  // else can observe a session, on the same reasoning as the injection recovery above.
  const recoveredWaitpoints = await recoverWaitpoints();
  if (recoveredWaitpoints.delivered > 0 || recoveredWaitpoints.spooled > 0) {
    log.info(`Recovered ${recoveredWaitpoints.delivered} waitpoint wake(s), ${recoveredWaitpoints.spooled} spooled signal(s)`);
  }

  // The UI service backs both the TUI gateway and the Web UI transport.
  const uiService = buildUiService({ adapter, bus, scheduler, serverUpdateCoordinator });
  extractTuiAdapter(adapter)?.setUiService(uiService);

  // ── Web UI tRPC HTTP+SSE transport-host (opt-in via CORTEX_UI_HTTP) ──────
  // The Web UI transport (tRPC AppRouter + HTTP/SSE host + SPA serving) lives in-core under
  // platform/ui-http and pulls @trpc/server + jose. Core (Slack/TUI-only) must not load it: the
  // gate module does the CORTEX_UI_HTTP check and, only in the enabled branch, dynamic-imports the
  // transport — so an unset flag means @trpc/server + jose never enter the runtime graph. app.ts
  // statically imports only the import-free gate, keeping its static graph @trpc-free.
  try {
    const ui = await createUiHttpIfEnabled(uiService, `${main.host}:${main.port}`);
    if (ui) main.server.mountUi(ui);
  } catch (e) {
    log.warn(`CORTEX_UI_HTTP is set but the Web UI transport failed to load: ${(e as Error).message}`);
  }
  // Bound with the UI so the port answers once the UI can serve; a port that cannot be bound ends
  // this process here, before any platform connects.
  await listenOrExit(main);
  shutdownHandles.mainHttpServer = main.server;
  markBootPhase('uiHttp');

  // Binds the TUI gateway; Slack/Feishu connect in the background with bounded retries, and a
  // platform that fails or stalls ends in a system notice rather than a stalled boot. Nothing below
  // needs their sockets: every outbound post, including the notices, goes through their HTTP APIs.
  shutdownHandles.platformConnections = await startPlatformAdapters(adapter);
  markBootPhase('platforms');

  // Let the supervisor reach the operator through us — it has no platform adapter of its own.
  subscribeDaemonNotices(adapter);

  void sendStartupDmIfConfigured(adapter, {
    machine: process.env.CORTEX_MACHINE,
    restartReason: process.env.CORTEX_RESTART_REASON,
  }).then((notified) => {
    if (!notified) log.info('Startup DM skipped: no admin channel configured.');
  }).catch((error) => log.warn(`Failed to send startup DM: ${(error as Error).message}`));

  // Recover unsent messages from WAL and start drain loop
  const recoveredCount = await oq.recover();
  if (recoveredCount > 0) {
    log.info(`OutboundQueue: recovered ${recoveredCount} pending messages from WAL`);
    oq.drain().catch(e => log.error(`OutboundQueue drain failed: ${(e as Error).message}`));
  }
  oq.startDrainLoop();

  // Execution environments: copy-if-missing the shipped defaults (a sealed trial home brings its
  // own), then load and watch config/environments/.
  if (syncManagedAssets) mergeDefaultEnvironments(DEFAULT_ENVIRONMENTS_DIR, ENVIRONMENTS_DIR);
  loadEnvironments();
  startEnvironmentWatcher();
  initializeProductionAttemptIdentity({
    configurationRevision: () => ({
      models: getModelsConfigRevision(), environments: getEnvironmentRevision(),
    }),
  });
  shutdownHandles.stopModelsWatcher = startModelsWatcher(modelsRepo, MODELS_FILE, () => {
    bus.publish({ type: 'config.changed', section: 'models' });
  });
  // Open boards refresh live: their directories and the user stylesheet are watched.
  shutdownHandles.stopBoardWatcher = startBoardWatcher(bus);
  await executionRepo.archiveTerminal().catch((e) => log.error(`Execution archive failed: ${(e as Error).message}`));

  // --- Rate-limit recovery (ordered) ---
  // 1) Hydrate the persisted resume queue. 2) Arm the throttle; its restart-recovery may fire
  //    onResume synchronously, draining the queue. 3) Evaluate any remaining entries against the
  //    restored active-provider set.
  await initResumeRegistry({
    save: (entries) => providerStateRepo.setResumeQueue(entries),
    load: () => providerStateRepo.getResumeQueue(),
  }, () => { bus.publish({ type: 'rate-limit.changed' }); });
  await initRateLimitThrottle(adapter, {
    save: (state) => providerStateRepo.setRateLimitThrottle(state),
    load: () => providerStateRepo.getRateLimitThrottle(),
  }, () => { void dispatchPendingResumes(adapter); },
  () => { bus.publish({ type: 'rate-limit.changed' }); });
  // The five-hour stop arms that throttle before it stops a turn, so it starts after it; a throttle
  // change (a manual clear, a policy edit) re-evaluates it.
  await initQuotaStop();
  bus.subscribe('rate-limit.changed', () => { void refreshQuotaStop(); });
  // A Codex throttle notice also offers a banked reset when the account holds one; the button
  // opens the `!usage` confirm step, so spending one always takes a second click.
  setRateLimitNoticeActions((provider, route, windowType) => usageResetNoticeActions(provider, route, windowType));

  // Rate-limit notices carry a "Resume now" button (Slack/Feishu interactive). Clicking it
  // clears the throttle early for that provider (or all when the value is empty) and dispatches
  // paused work immediately — the same recovery path as a natural window expiry.
  adapter.onAction(RATE_LIMIT_CLEAR_ACTION_ID, async (ctx) => {
    const result = await releaseQuotaByKey(ctx.value || null);
    const conduit = ctx.messageRef?.conduit ?? '';
    const names = result.cleared.map((c) => c.displayName).join(', ');
    const text = result.cleared.length > 0
      ? `Rate limit cleared for ${names} — paused work is resuming now.`
      : 'No active rate limit to clear.';
    await adapter.postMessage(
      { type: 'interactive-reply', conduit, sessionId: '' },
      { text },
      { threadId: ctx.messageRef?.messageId },
    ).catch((e) => log.error(`rate-limit:clear reply failed: ${(e as Error).message}`));
  });
  quotaRecoveryReady = true;
  onSettingsChange((keys) => {
    if (keys.some(key => ['autoResume', 'accountFailover', 'providerRateLimits'].includes(key))) {
      bus.publish({ type: 'rate-limit.changed' });
    }
  });
  log.info(`Startup: evaluating ${getResumeCount()} legacy resumes and durable delivery backlog`);
  await dispatchPendingResumes(adapter);

  // The first sweep runs in the background so boot never waits on it; the session registry
  // serializes it against every other session mutation.
  retentionController.start();

  // M1: Initialize project registry (scaffolds general/, scans PROJECTS_DIR, starts fs.watch watcher)
  await projectStore.initialize();
  markBootPhase('projects');

  prewarmPiBackend();
  startClientHub(main);

  startClientHotReloadJob(
    getSettings().clientHotReloadEnabled,
    () => initClientHotReload((text) => { void emitSystemNotice(adapter, { text }); }),
    startAllRemoteClients,
  );

  // DR-0013: server auto-update — first check after 60s, then every 24h.
  // Both timers are unref'd so they never hold the process open, and the default latest-version
  // probe is async (runFile), so neither blocks the event loop.
  const runUpdateCheck = async (): Promise<void> => {
    const result = await serverUpdateCoordinator.check();
    if (result.status !== 'error') return;
    // log.error feeds the telemetry error digest, so it carries only the failure class; npm's words stay local.
    log.error(`Server auto-update check failed: ${result.failure ?? result.reason}`);
    if (result.detail) log.warn(`Server auto-update check detail: ${result.detail}`);
  };
  const bootUpdateCheck = setTimeout(() => { void runUpdateCheck(); }, 60_000);
  bootUpdateCheck.unref?.();

  const dailyUpdateCheck = setInterval(() => { void runUpdateCheck(); }, 24 * 60 * 60 * 1000);
  dailyUpdateCheck.unref?.();

  await scheduler.start();
  markBootPhase('scheduler');

  // Daily store archival: move week-old terminal execution records to data/archive/*.jsonl.
  // Keeps the hot stores small — their full-map sync stringify on every persist is the main
  // event-loop stall source when they grow to multi-MB.
  startStoreArchiveJob(getSettings().storeArchiveEnabled, async () => {
    try {
      await executionRepo.archiveTerminal();
    } catch (e) {
      log.error(`Daily store archive failed: ${(e as Error).message}`);
    }
  });

  main.server.mountWebhook(createWebhookHandler());

  // S13: register hook-bridge event subscribers (bodies extracted to orch/routing/hook-bridge-subscribers.ts)
  registerHookBridgeSubscribers(bus, adapter, planApprovals);
  installTeamDelivery(bus);
  // Claude prompt caches of idle sessions that still expect a wake, read before their hour runs out.
  startCacheKeepWarm();
  // Claude's five-hour window, reopened after it closes while Claude sits idle (when enabled).
  startClaudeWindowWarmup();
  // Worker reports a restart kept from their leads: delivered now that sessions and the adapter are up.
  void flushTeamOutbox()
    .then((n) => { if (n > 0) log.info(`Delivered ${n} worker report(s) kept across the restart`); })
    .catch((error) => log.error(`Team outbox flush failed: ${(error as Error).message}`));

  // The same seam for PI's in-process `agent`: registering a background run reaches the delivery
  // route above, so the adapter declares the port (D10) and the composition root fills it.
  setPiBackgroundSubagentBridge({ startBackgroundSubagent, stopBackgroundSubagent });

  startMemoryWatcher();

  // Waitpoints: drains the signal spool, ages out expired waitpoints and retries any wake whose
  // delivery failed. Every in-memory fast path dies with the process; this does not.
  startWaitpointSweep();
  // Monitors: commands running detached since before this boot are read again from where the
  // previous process stopped.
  startMonitorLoop();
  startTelemetryService();
  startBuiltinJobs();

  void emitCortexEvent('cortex:server.start', {
    version: CORTEX_VERSION,
    pid: process.pid,
  }).catch(() => {});
  // Show the selection an unconfigured channel will use.
  const bootConfig = modelsRepo.readIfPresent()?.default ? resolveConfiguredDefaultRun() : null;
  const selectionSummary = bootConfig
    ? `model: ${bootConfig.model} · backend: ${bootConfig.backend}`
    : 'provider setup required';
  log.info(
    `Cortex agent is running (${adapter.name}) — ${selectionSummary}`
    + ` · boot ${Math.round(performance.now())}ms (imports ${importsMs}ms)`,
  );
  recordStartup(importsMs);
  syncTerminalCommand();
})();
