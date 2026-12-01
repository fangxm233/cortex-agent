// The ui-service's dependencies, wired to the real stores and orchestration paths. Everything that
// reaches orchestration is an injected callback, so the ui-service domain never imports it.
import * as path from 'path';
import { CONTEXT_DIR } from '@core/paths.js';
import { sessionStates } from '@core/session-state.js';
import { sessionTodos } from '@core/session-todos.js';
import type { EventBus } from '@events/index.js';
import type { PlatformAdapter } from '@platform/index.js';
import { conversationLedger } from '@store/conversation-ledger-repo.js';
import { conversationHistory } from '@store/conversation-history-repo.js';
import { pendingInjectionRepo } from '@store/pending-injection-repo.js';
import { sessionStore, type Session } from '@store/session-registry-repo.js';
import { waitpointRepo } from '@store/waitpoint-repo.js';
import { monitorRepo } from '@store/monitor-repo.js';
import {
  applyChannelSelection, clearChannelAgentSelection, getModelMemory,
  getSelectionDefault, resolveBackendForChannel, switchChannelAgent,
} from '@domain/agents/index.js';
import { getSubagentChildStatuses } from '@domain/agents/subagent/registry.js';
import { getCostSummary } from '@domain/costs/cost-tracker.js';
import * as executionRegistry from '@domain/executions/registry.js';
import { projectStore } from '@domain/projects/index.js';
import { getOnlineDevices, isDeviceOnline, sendCommand } from '@domain/remote/client-manager.js';
import { getMachineRegistry } from '@domain/remote/machine-registry.js';
import { isSessionCompactionSupported } from '@domain/runs/compact.js';
import type { Scheduler } from '@domain/scheduling/scheduler.js';
import { createDirectSession, adoptScheduledSession } from '@domain/sessions/session-lifecycle.js';
import { setSessionAsync } from '@domain/sessions/session.js';
import type { ServerUpdateCoordinator } from '@domain/system/server-update-coordinator.js';
import { createUiService, type SessionCacheHeat, type UiService, type UiServiceDeps } from '@domain/ui-service/index.js';
import { discardHeld, listHeldSessions, sendHeldNow } from '../orchestration/quota-held.js';
import { cancelWaitpoint } from '@domain/waitpoints/service.js';
import { answerQuestion } from '@orch/interactions/answer-question.js';
import { answerRestoredAsk } from '@orch/interactions/restored-ask.js';
import { interactionRecords } from '@orch/interactions/interaction-records.js';
import { planApprovals } from '@orch/interactions/plan-approvals.js';
import { respondToPlan } from '@orch/interactions/plan-response.js';
import { cancelChannelRuns, cancelLiveExecution } from '@orch/routing/commands/cancel.js';
import { deliverToSessionDetached } from '@orch/session-gateway.js';
import { compactSessionContext } from '../orchestration/session-compact.js';
import { rewindWebSession } from '../orchestration/session-rewind.js';
import { createSessionDeletion } from '@orch/session-deletion.js';
import { snapshotInlineMedia } from '@orch/inline-media.js';
import { cancelMonitor } from '@orch/monitor-service.js';
import { cacheHeat } from '@orch/cache-heat.js';
import { moveDraftAttachments } from './draft-attachments.js';
import { listRemoteDirectory } from '@domain/remote/device-list.js';
import { buildStatsService } from './stats-wiring.js';

export interface UiServiceWiring {
  adapter: PlatformAdapter;
  bus: EventBus;
  scheduler: Scheduler;
  serverUpdateCoordinator: Pick<ServerUpdateCoordinator, 'check'>;
}

export function buildUiService(w: UiServiceWiring): UiService {
  return createUiService({
    checkServerUpdate: () => w.serverUpdateCoordinator.check(),
    resolveMedia: snapshotInlineMedia,
    projectStore,
    sessionStore,
    scheduler: w.scheduler,
    executionRegistry,
    // Queries retain armed records and undelivered wakes, hiding settled records.
    waitpointRegistry: {
      list: () => waitpointRepo.list(),
      cancel: (id: string) => cancelWaitpoint(id),
    },
    monitorRegistry: {
      list: () => monitorRepo.list(),
      stop: (id: string) => cancelMonitor(id),
    },
    approvalsPath: path.join(CONTEXT_DIR, 'PENDING_APPROVALS.md'),
    runningExecutions: sessionStates,
    costSummary: getCostSummary,
    stats: buildStatsService(),
    conversationHistory,
    getSubagentChildStatuses,
    pendingInjections: pendingInjectionRepo,
    clientRegistry: clientRegistryDep(),
    bus: w.bus,
    adapter: w.adapter,
    ...sessionRunDeps(w.adapter),
    ...createSessionDeletion({
      bus: w.bus,
      scheduler: w.scheduler,
      unbindConduits: (projectId) => w.adapter.unbindProjectConduit(projectId),
    }),
    ...sessionSelectionDeps(),
    ...interactionDeps(),
    getCacheHeat: cacheHeatDep,
    quotaHeld: { list: listHeldSessions, send: sendHeldNow, discard: discardHeld },
  });
}

/** The composer's cache indicator: the keep-warm clock as ISO times. */
async function cacheHeatDep(session: Session): Promise<SessionCacheHeat | null> {
  const heat = await cacheHeat(session);
  if (!heat) return null;
  const iso = (ms: number) => new Date(ms).toISOString();
  const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));
  return {
    touchedAt: iso(heat.touchedAt), expiresAt: iso(heat.expiresAt),
    keepWarmUntil: isoOrNull(heat.keepWarmUntil), nextRefreshAt: isoOrNull(heat.nextRefreshAt),
    lastRequest: heat.lastRequest ? { ...heat.lastRequest, at: iso(heat.lastRequest.at) } : null,
    miss: heat.miss,
  };
}

/** Machines screen: static config (getMachineRegistry) joined with live WebSocket state. */
function clientRegistryDep(): UiServiceDeps['clientRegistry'] {
  return {
    getOnlineDevices,
    isDeviceOnline,
    getMachineRegistry,
    // machines.detail expand: run the read-only telemetry probe over the existing client WebSocket.
    probeMachine: async (device, command, timeout) => {
      const result = await sendCommand(device, { action: 'bash', params: { command }, timeout });
      return typeof result?.stdout === 'string' ? result.stdout : '';
    },
    // Path picker: one directory on the device, through its client's `list` action.
    listDirectory: (device, params) => listRemoteDirectory(device, params),
  };
}

type SessionRunDeps = Pick<UiServiceDeps,
  | 'sendSessionMessage' | 'cancelSessionRun' | 'cancelLiveExecution' | 'supportsSessionCompaction'
  | 'getSessionTodos' | 'compactSession' | 'rewindSession' | 'createDirectSession'
  | 'adoptScheduledSession' | 'moveDraftAttachments'>;

/** Starting, sending to, stopping and rewinding a session's runs. */
function sessionRunDeps(adapter: PlatformAdapter): SessionRunDeps {
  return {
    sendSessionMessage: ({ channel, text, attachments }) => deliverToSessionDetached({ channel, text, attachments, origin: 'web-user' }),
    // Stop: the same channel-cancel path the no-arg/`--all` !cancel command uses.
    cancelSessionRun: ({ channel }) => cancelChannelRuns(channel),
    cancelLiveExecution,
    // Manual context compact: both the Web mutation and !compact command share the idle-only
    // orchestration coordinator; sessions.list receives the matching display capability hint.
    supportsSessionCompaction: (session) => isSessionCompactionSupported(session),
    getSessionTodos: (sessionId) => sessionTodos.get(sessionId),
    compactSession: ({ sessionId }) => compactSessionContext(sessionId),
    rewindSession: (opts) => rewindWebSession({ ...opts, adapter }),
    createDirectSession: (opts) => createDirectSession({
      sessionStore,
      setChannelSession: setSessionAsync,
      initConversation: async (channel, a) => { await conversationLedger.initConversation(channel, a); },
      resolveBackend: resolveBackendForChannel,
    }, opts),
    // Replying to a scheduled run (design 27b) adopts it as a normal direct session on its own
    // web:<sid> conduit before the send.
    adoptScheduledSession: ({ sessionId }) => adoptScheduledSession(sessionStore, sessionId),
    // Draft uploads are promoted into the newly-created session before its first turn is sent.
    moveDraftAttachments,
  };
}

type SessionSelectionDeps = Pick<UiServiceDeps,
  | 'switchSessionAgent' | 'applySessionSelection'
  | 'getModelMemory' | 'getSelectionDefault'>;

/** The environment and engine a session runs: the shared domain rules. */
function sessionSelectionDeps(): SessionSelectionDeps {
  return {
    // A null name is the "follow the global default" row, which clears the channel's selection.
    switchSessionAgent: async ({ channel, name }) => {
      if (name === null) {
        await clearChannelAgentSelection(channel);
        return { ok: true, agentName: null };
      }
      const res = await switchChannelAgent({ channel, name });
      return res.ok === true
        ? { ok: true, agentName: res.agentName }
        : { ok: false, agentName: null, reason: res.reason };
    },
    applySessionSelection: (opts) => applyChannelSelection(opts),
    getModelMemory: () => getModelMemory(),
    // What a draft composer starts on before any session exists.
    getSelectionDefault: () => getSelectionDefault(),
  };
}

type InteractionDeps = Pick<UiServiceDeps,
  'getPendingAskUser' | 'getPendingPlan' | 'isInteractionPending' | 'answerQuestion' | 'respondPlan'>;

/** Pending ask-user / plan-approval cards, served from the interaction entity index. */
function interactionDeps(): InteractionDeps {
  return {
    getPendingAskUser: (channel) => {
      // `blocking` distinguishes a session stalled on the answer from one that asked and kept
      // going (cortex_ask_user blocking:false) — only the former is "awaiting user action". A
      // non-blocking ask never expires, so a blocking one is preferred when both are pending.
      const asks = interactionRecords.getPendingByChannel(channel).filter((e) => e.kind === 'ask-user');
      const entry = asks.find((e) => e.payload.blocking !== false) ?? asks[0];
      if (!entry) return null;
      return { requestId: entry.id, questions: entry.payload.questions ?? [], blocking: entry.payload.blocking !== false };
    },
    getPendingPlan: (channel) => {
      const entry = interactionRecords.getPendingByChannel(channel).find((e) => e.kind === 'plan-approval');
      if (!entry) return null;
      return { requestId: entry.id, planContent: entry.payload.planContent ?? '', planFilePath: entry.payload.planFilePath ?? null };
    },
    // Transcript materialization liveness signal (pending rows with no live entry derive to expired).
    isInteractionPending: (id) => interactionRecords.isPending(id),
    // Resolving persists the entity, broadcasts session.interaction to every client and unblocks
    // the waiting MCP tool. First writer wins.
    // A miss with a sessionId may be a non-blocking ask from before a restart.
    answerQuestion: async (requestId, answers, sessionId) => {
      const outcome = answerQuestion(requestId, answers, 'web');
      if (outcome !== 'not-found' || !sessionId) return outcome;
      return answerRestoredAsk(sessionId, requestId, answers, 'web');
    },
    respondPlan: (requestId, approved, feedback) => respondToPlan(
      { planApprovals, interactionRecords },
      requestId,
      approved,
      feedback,
      'web',
    ),
  };
}
