// Graceful SIGTERM shutdown: an ordered list of steps, each run even when an earlier one fails.
import { createLogger } from '@core/log.js';
import { emitCortexEvent } from '@core/hook-bus.js';
import { CORTEX_VERSION } from '@core/version.js';
import { flushAllRepositories } from '@core/json-repository.js';
import { engines } from '@domain/runs/engines.js';
import { stopBuiltinJobs } from '@domain/scheduling/builtin-jobs.js';
import { stopTelemetry } from '@domain/telemetry/service.js';
import { setCrashPhase } from '@domain/telemetry/crash.js';
import { stopClientManager } from '@domain/remote/client-manager.js';
import { stopMachineRegistryWatcher } from '@domain/remote/machine-registry.js';
import { stopAllDevicePorts } from '@domain/remote/device-port.js';
import { forgetDeviceBrowsers } from '@domain/remote/device-browser.js';
import { shutdownBrowserBroker } from '@domain/browser/broker.js';
import { stopDiskMonitor } from '@domain/monitor/disk-monitor.js';
import { stopEventLoopMonitor } from '@domain/monitor/event-loop-monitor.js';
import { flushLeaderboardUploads } from '@domain/costs/leaderboard-upload.js';
import { stopBrowser } from '@platform/browser/managed-browser.js';
import { stopWaitpointSweep } from '../orchestration/waitpoint-sweep.js';
import { stopMonitorLoop } from '../orchestration/monitor-service.js';
import { stopAgendaReminders } from '../orchestration/agenda-reminder-delivery.js';
import { stopCacheKeepWarm } from '../orchestration/cache-keep-warm.js';
import { stopClaudeWindowWarmup } from '../orchestration/claude-window-warmup.js';

const log = createLogger('shutdown');

export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

/** What the steps stop. Boot fills the optional ones as it brings each service up. */
export interface ShutdownHandles {
  bus: { close(): unknown };
  outboundQueue: { stop(): Promise<void>; flush(): Promise<void> };
  scheduler: { stop(): void };
  retention: { stop(): Promise<void> };
  platformConnections?: { stop(): Promise<void> } | null;
  mainHttpServer?: { close(): Promise<void> } | null;
  stopModelsWatcher?: (() => void) | null;
  stopBoardWatcher?: (() => void) | null;
}

function serviceSteps(h: ShutdownHandles): ShutdownStep[] {
  return [
    { name: 'announce', run: () => { void emitCortexEvent('cortex:server.shutdown', { version: CORTEX_VERSION, pid: process.pid, reason: 'SIGTERM' }).catch(() => {}); } },
    { name: 'builtin jobs', run: stopBuiltinJobs },
    { name: 'platforms', run: () => h.platformConnections?.stop() },
    { name: 'retention sweep', run: () => h.retention.stop() },
    { name: 'agent engines', run: () => engines.closeAll() },
    { name: 'client manager', run: stopClientManager },
    { name: 'machine watcher', run: stopMachineRegistryWatcher },
    { name: 'models watcher', run: () => h.stopModelsWatcher?.() },
    { name: 'board watcher', run: () => h.stopBoardWatcher?.() },
    // Leases first: their timers would otherwise fire against a browser that is already gone.
    { name: 'browser leases', run: shutdownBrowserBroker },
    // A Chrome that outlives the daemon keeps the profile locked, so the next launch would attach to
    // an instance nothing is supervising.
    { name: 'browser', run: stopBrowser },
    // Device ports are loopback listeners held by this process; nothing reclaims them on its behalf.
    { name: 'device ports', run: stopAllDevicePorts },
    // A device's Chrome is on someone else's machine and is not ours to kill on the way out; the next
    // acquire re-verifies, so leaving it running costs a window and nothing else.
    { name: 'device browsers', run: forgetDeviceBrowsers },
    { name: 'http server', run: () => h.mainHttpServer?.close() },
    { name: 'disk monitor', run: stopDiskMonitor },
    { name: 'event-loop monitor', run: stopEventLoopMonitor },
  ];
}

function drainSteps(h: ShutdownHandles): ShutdownStep[] {
  return [
    // Timers stop BEFORE the stores drain — otherwise a late-firing timer can enqueue a write after
    // its store's flush resolved, losing that write.
    { name: 'scheduler', run: () => h.scheduler.stop() },
    { name: 'waitpoint sweep', run: stopWaitpointSweep },
    { name: 'monitor loop', run: stopMonitorLoop },
    { name: 'agenda reminders', run: stopAgendaReminders },
    { name: 'cache keep-warm', run: stopCacheKeepWarm },
    { name: 'claude window warm-up', run: stopClaudeWindowWarmup },
    // Pending WAL entries survive on disk for the next startup.
    { name: 'outbound drain loop', run: () => h.outboundQueue.stop() },
    // After the engines closed, so turns cancelled by the shutdown are in the persisted rollup.
    { name: 'telemetry', run: stopTelemetry },
    // SIGTERM landing between `writeFile(tmp)` and `rename(tmp, target)` in atomic-write.ts leaves
    // orphan .tmp.* siblings; the daemon gives 5s before SIGKILL, well over what this needs.
    { name: 'flush stores', run: () => Promise.allSettled([h.bus.close(), h.outboundQueue.flush(), flushAllRepositories()]) },
    // After the engines closed, so the last turns' ledger rows are already queued.
    { name: 'usage uploads', run: () => flushLeaderboardUploads() },
  ];
}

export function shutdownSteps(h: ShutdownHandles): ShutdownStep[] {
  return [...serviceSteps(h), ...drainSteps(h)];
}

export async function runShutdown(steps: ShutdownStep[]): Promise<void> {
  for (const step of steps) {
    setCrashPhase(`shutdown:${step.name}`);
    try {
      await step.run();
    } catch (error) {
      log.warn(`Shutdown step "${step.name}" failed: ${(error as Error).message}`);
    }
  }
}

/** Run the shutdown steps on SIGTERM, then exit 0. */
export function installSigtermShutdown(h: ShutdownHandles): void {
  process.on('SIGTERM', () => {
    void runShutdown(shutdownSteps(h)).then(() => process.exit(0));
  });
}
