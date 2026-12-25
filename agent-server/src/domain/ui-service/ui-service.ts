import type {
  UiServiceDeps, UiService, QueryScope, MutateOp, Result, QueryParams, QueryReturn, MutateArgs, MutateReturn,
  UiCallContext, Err,
} from './types.js';
import { handleProjectsList } from './query/projects.js';
import { handleSystemQuotaGate } from './query/quota.js';
import {
  handleSystemQuotaHeldDiscard, handleSystemQuotaHeldSend, handleSystemQuotaRelease, handleSystemQuotaRestore,
} from './mutate/quota.js';
import { handleSetStarred, handleRenameSession } from './mutate/session-metadata.js';
import {
  handleSessionsTranscript,
  handleSessionsSubagentTranscript,
  handleSessionsDebugDetails,
  handleSessionsPendingInteraction,
  handleSessionsCacheHeat,
} from './query/sessions.js';
import { handleSchedulesList } from './query/schedules.js';
import {
  handleBoardsList,
  handleBoardsGet,
  handleBoardsDecisions,
  handleBoardsStyle,
} from './query/boards.js';
import { handleExecutionsList, handleExecutionsGet } from './query/executions.js';
import { handleWaitpointsList } from './query/waitpoints.js';
import { handleMonitorsList } from './query/monitors.js';
import { handleAgendaExportIcs, handleAgendaGet, handleAgendaList, handleAgendaTasks, handleAgendaRecentReminders, handleAgendaSettings } from './query/agenda.js';
import { handleMemoryTree, handleMemoryFile } from './query/memory.js';
import { handleApprovalsList } from './query/approvals.js';
import { handleIssuesList } from './query/issues.js';
import { handleNotesList } from './query/notes.js';
import { handleCostSummary } from './query/cost.js';
import { handleStatsQuotaWindows, handleStatsTools, handleStatsUsage } from './query/stats.js';
import { handlePlatformSettingsSet } from './mutate/platform-settings.js';
import { handleConfigGet } from './query/config.js';
import { handleAuthFlowState, handleAuthStatus } from './query/auth.js';
import { handleConnectionsEndpoint, handleConnectionsList } from './query/connections.js';
import { handleUsageSharingGet } from './query/usage-sharing.js';
import { handleTelemetryInfo } from './query/telemetry.js';
import { handleTelemetryReport } from './mutate/telemetry.js';
import { handlePerfSessionOpen } from './mutate/perf.js';
import { handleSessionsList, handleSessionsWindow, handleSessionsGet, handleSessionsSearch } from './query/session-list.js';
import { handleModelsCatalog } from './query/models.js';
import { handleHooksList } from './query/hooks.js';
import { handleMachinesList } from './query/machines.js';
import { handleFsList, handleFsRecent } from './query/fs.js';
import { handleFsTouchRecent } from './mutate/fs.js';
import { handleSetAllowedPaths } from './mutate/allowed-paths.js';
import { handleMachineDetail } from './query/machine-detail.js';
import { handleSkillsList, handleSkillsSession } from './query/skills.js';
import { handlePluginsList } from './query/plugins.js';
import { handlePluginsSkillFile, handlePluginsMcpRead } from './query/plugin-source.js';
import { handleEnvironmentsList, handleEnvironmentsGet } from './query/environments.js';
import {
  handleSystemDaemonStatus,
  handleSystemRateLimitStatus,
  handleSystemUsageStatus,
  handleSystemVersion,
  handleSystemNotices,
  handleSystemUpdateStatus,
  handleSystemClaudeCode,
} from './query/system.js';
import {
  handleConfigSet,
  handleConfigSetProviderRateLimitPolicy,
} from './mutate/config.js';
import {
  handleHooksCreate,
  handleHooksUpdate,
  handleHooksSetEnabled,
  handleHooksRemove,
  handleHooksTest,
} from './mutate/hooks.js';
import {
  handleModelsFavoriteAdd,
  handleModelsFavoriteRemove,
  handleModelsSetDefault,
  handleModelsSetThinking,
  handleModelsSetDelegation,
} from './mutate/models.js';
import {
  handleEnvironmentsValidate,
  handleEnvironmentsSave,
  handleEnvironmentsDelete,
  handleEnvironmentsSavePrompt,
} from './mutate/environments.js';
import { handlePluginsAssign } from './mutate/plugins.js';
import {
  handlePluginsSkillWrite,
  handlePluginsSkillCreate,
  handlePluginsSkillMove,
  handlePluginsSkillRemove,
  handlePluginsSkillRevert,
  handlePluginsCreate,
  handlePluginsRemove,
  handlePluginsConvertToPortable,
  handlePluginsMcpWrite,
} from './mutate/plugin-packages.js';
import { handleCreateProject, handleDeleteProject } from './mutate/projects.js';
import { handleCreateSession, handleSendSession, handleCancelSession, handleDeleteSession, handleCompactSession, handleSetAgent, handleSetSelection, handleCreateAndSend, handleMarkReadSession, handleMarkManyReadSessions, handleAnswerQuestion, handleRespondPlan, handleRespondDecision, handleCancelResume, handleRewindSession, handleResolveUnsent } from './mutate/sessions.js';
import { handleCancelExecution } from './mutate/executions.js';
import { handleCancelWaitpoint } from './mutate/waitpoints.js';
import { handleStopMonitor } from './mutate/monitors.js';
import { handleAgendaAdd, handleAgendaImportIcs, handleAgendaRemove, handleAgendaUpdate, handleAgendaUpdateSettings } from './mutate/agenda.js';
import {
  handlePauseSchedule,
  handleResumeSchedule,
  handleRemoveSchedule,
  handleAddSchedule,
  handleUpdateSchedule,
} from './mutate/schedules.js';
import { handleApproveApproval, handleRejectApproval, handleRequestApproval } from './mutate/approvals.js';
import { handleIssuesDelete, handleIssuesHandle } from './mutate/issues.js';
import {
  handleNotesAdd,
  handleNotesClearCompleted,
  handleNotesDelete,
  handleNotesSetCompleted,
  handleNotesUpdate,
} from './mutate/notes.js';
import {
  handleSystemRestart,
  handleSystemClearRateLimit,
  handleSystemRefreshUsage,
  handleSystemRedeemUsageReset,
  handleSystemCheckUpdate,
  handleSystemApplyUpdate,
  handleSystemSkipUpdate,
  handleSystemCheckClaudeCode,
  handleSystemUpdateClaudeCode,
} from './mutate/system.js';
import {
  handleAuthAddAccount,
  handleAuthCancelFlow,
  handleAuthLogout,
  handleAuthRemoveAccount,
  handleAuthRefreshLogin,
  handleAuthSyncModels,
  handleAuthRespondPrompt,
  handleAuthStartLogin,
} from './mutate/auth.js';
import { handleConnectionsRemove, handleConnectionsUpsert } from './mutate/connections.js';
import { handleUsageSharingSet } from './mutate/usage-sharing.js';
import { createSubscription } from './subscribe.js';
import { AssistantSnapshots } from './assistant-snapshots.js';
import { handleResolveMedia } from './mutate/resolve-media.js';

/** One handler per query scope; a missing or mistyped handler fails compilation. */
export type QueryHandlerMap = {
  [S in QueryScope]: (deps: UiServiceDeps, params: QueryParams<S>) => Promise<QueryReturn<S>>;
};
/** One handler per mutate op; a missing or mistyped handler fails compilation. */
export type MutateHandlerMap = {
  [O in MutateOp]: (
    deps: UiServiceDeps, args: MutateArgs<O>, ctx: UiCallContext,
  ) => Promise<Result<MutateReturn<O>>>;
};

export const queryHandlers = {
  'projects.list': (deps) => handleProjectsList(deps),
  'sessions.list': (deps, params) => handleSessionsList(deps, params),
  'sessions.window': (deps, params) => handleSessionsWindow(deps, params),
  'sessions.get': (deps, params) => handleSessionsGet(deps, params),
  'sessions.search': (deps, params) => handleSessionsSearch(deps, params),
  'sessions.transcript': (deps, params) => handleSessionsTranscript(deps, params),
  'sessions.subagentTranscript': (deps, params) => handleSessionsSubagentTranscript(deps, params),
  'sessions.debugDetails': (deps, params) => handleSessionsDebugDetails(deps, params),
  'sessions.pendingInteraction': (deps, params) => handleSessionsPendingInteraction(deps, params),
  'sessions.cacheHeat': (deps, params) => handleSessionsCacheHeat(deps, params),
  'schedules.list': (deps, params) => handleSchedulesList(deps, params),
  'boards.list': (deps, params) => handleBoardsList(deps, params),
  'boards.get': (deps, params) => handleBoardsGet(deps, params),
  'boards.decisions': (deps, params) => handleBoardsDecisions(deps, params),
  'boards.style': (deps, params) => handleBoardsStyle(deps, params),
  'executions.list': (deps, params) => handleExecutionsList(deps, params),
  'waitpoints.list': (deps, params) => handleWaitpointsList(deps, params),
  'monitors.list': (deps, params) => handleMonitorsList(deps, params),
  'agenda.list': (deps, params) => handleAgendaList(deps, params),
  'agenda.get': (deps, params) => handleAgendaGet(deps, params),
  'agenda.tasks': (deps, params) => handleAgendaTasks(deps, params),
  'agenda.settings': (deps) => handleAgendaSettings(deps),
  'agenda.recentReminders': (deps, params) => handleAgendaRecentReminders(deps, params),
  'agenda.exportIcs': (deps, params) => handleAgendaExportIcs(deps, params),
  'executions.get': (deps, params) => handleExecutionsGet(deps, params),
  'memory.tree': (deps, params) => handleMemoryTree(deps, params),
  'memory.file': (deps, params) => handleMemoryFile(deps, params),
  'approvals.list': (deps, params) => handleApprovalsList(deps, params),
  'issues.list': (deps, params) => handleIssuesList(deps, params),
  'notes.list': (deps, params) => handleNotesList(deps, params),
  'cost.summary': (deps, params) => handleCostSummary(deps, params),
  'stats.usage': (deps, params) => handleStatsUsage(deps, params),
  'stats.tools': (deps, params) => handleStatsTools(deps, params),
  'stats.quotaWindows': (deps, params) => handleStatsQuotaWindows(deps, params),
  'config.get': (deps, params) => handleConfigGet(deps, params),
  'auth.status': (deps, params) => handleAuthStatus(params, deps.getAuthStatus),
  'auth.flowState': (deps, params) => handleAuthFlowState(params, deps.authLogin?.getState),
  'connections.list': (deps, params) => handleConnectionsList(deps, params),
  'connections.endpoint': (deps, params) => handleConnectionsEndpoint(deps, params),
  'usageSharing.get': (deps, params) => handleUsageSharingGet(deps, params),
  'telemetry.info': (deps, params) => handleTelemetryInfo(deps, params),
  'models.catalog': (deps, params) => handleModelsCatalog(deps, params),
  'hooks.list': (deps, params) => handleHooksList(deps, params),
  'machines.list': (deps, params) => handleMachinesList(deps, params),
  'machines.detail': (deps, params) => handleMachineDetail(deps, params),
  'fs.list': (deps, params) => handleFsList(deps, params),
  'fs.recent': (deps, params) => handleFsRecent(deps, params),
  'skills.list': (deps, params) => handleSkillsList(deps, params),
  'skills.session': (deps, params) => handleSkillsSession(deps, params),
  'plugins.list': (deps, params) => handlePluginsList(deps, params),
  'plugins.skillFile': (deps, params) => handlePluginsSkillFile(deps, params),
  'plugins.mcpRead': (deps, params) => handlePluginsMcpRead(deps, params),
  'environments.list': (deps, params) => handleEnvironmentsList(deps, params),
  'environments.get': (deps, params) => handleEnvironmentsGet(deps, params),
  'system.daemonStatus': (_deps, params) => handleSystemDaemonStatus(params),
  'system.rateLimitStatus': (_deps, params) => handleSystemRateLimitStatus(params),
  'system.quotaGate': (deps, params) => handleSystemQuotaGate(deps, params),
  'system.usageStatus': (_deps, params) => handleSystemUsageStatus(params),
  'system.notices': (_deps, params) => handleSystemNotices(params),
  'system.updateStatus': (_deps, params) => handleSystemUpdateStatus(params),
  'system.version': (_deps, params) => handleSystemVersion(params),
  'system.claudeCode': (_deps, params) => handleSystemClaudeCode(params),
} satisfies QueryHandlerMap;

export const mutateHandlers = {
  'projects.create': (deps, args) => handleCreateProject(deps, args),
  'projects.delete': (deps, args) => handleDeleteProject(deps, args),
  'sessions.create': (deps, args) => handleCreateSession(deps, args),
  'sessions.send': (deps, args) => handleSendSession(deps, args),
  'sessions.cancel': (deps, args) => handleCancelSession(deps, args),
  'sessions.resolveUnsent': (deps, args) => handleResolveUnsent(deps, args),
  'sessions.delete': (deps, args) => handleDeleteSession(deps, args),
  'sessions.compact': (deps, args) => handleCompactSession(deps, args),
  'sessions.setAgent': (deps, args) => handleSetAgent(deps, args),
  'sessions.setSelection': (deps, args) => handleSetSelection(deps, args),
  'sessions.createAndSend': (deps, args) => handleCreateAndSend(deps, args),
  'sessions.setStarred': (deps, args) => handleSetStarred(deps, args),
  'sessions.rename': (deps, args) => handleRenameSession(deps, args),
  'sessions.markRead': (deps, args) => handleMarkReadSession(deps, args),
  'sessions.markManyRead': (deps, args) => handleMarkManyReadSessions(deps, args),
  'sessions.answerQuestion': (deps, args) => handleAnswerQuestion(deps, args),
  'sessions.respondPlan': (deps, args) => handleRespondPlan(deps, args),
  'sessions.respondDecision': (deps, args) => handleRespondDecision(deps, args),
  'sessions.cancelResume': (_deps, args) => handleCancelResume(args),
  'sessions.rewind': (deps, args) => handleRewindSession(deps, args),
  'sessions.resolveMedia': (deps, args) => handleResolveMedia(deps, args),
  'sessions.setAllowedPaths': (deps, args) => handleSetAllowedPaths(deps, args),
  'fs.touchRecent': (deps, args) => handleFsTouchRecent(deps, args),
  'executions.cancel': (deps, args) => handleCancelExecution(deps, args),
  'waitpoints.cancel': (deps, args) => handleCancelWaitpoint(deps, args),
  'monitors.stop': (deps, args) => handleStopMonitor(deps, args),
  'agenda.add': (deps, args) => handleAgendaAdd(deps, args),
  'agenda.update': (deps, args) => handleAgendaUpdate(deps, args),
  'agenda.remove': (deps, args) => handleAgendaRemove(deps, args),
  'agenda.updateSettings': (deps, args) => handleAgendaUpdateSettings(deps, args),
  'agenda.importIcs': (deps, args) => handleAgendaImportIcs(deps, args),
  'schedules.pause': (deps, args) => handlePauseSchedule(deps, args),
  'schedules.resume': (deps, args) => handleResumeSchedule(deps, args),
  'schedules.remove': (deps, args) => handleRemoveSchedule(deps, args),
  'schedules.add': (deps, args) => handleAddSchedule(deps, args),
  'schedules.update': (deps, args) => handleUpdateSchedule(deps, args),
  'approvals.approve': (deps, args) => handleApproveApproval(deps, args),
  'approvals.reject': (deps, args) => handleRejectApproval(deps, args),
  'approvals.request': (deps, args) => handleRequestApproval(deps, args),
  'issues.handle': (deps, args) => handleIssuesHandle(deps, args),
  'issues.delete': (deps, args) => handleIssuesDelete(deps, args),
  'notes.add': (deps, args) => handleNotesAdd(deps, args),
  'notes.update': (deps, args) => handleNotesUpdate(deps, args),
  'notes.setCompleted': (deps, args) => handleNotesSetCompleted(deps, args),
  'notes.delete': (deps, args) => handleNotesDelete(deps, args),
  'notes.clearCompleted': (deps, args) => handleNotesClearCompleted(deps, args),
  'config.set': (deps, args) => handleConfigSet(deps, args),
  'config.setPlatform': (_deps, args) => handlePlatformSettingsSet(args),
  'config.setProviderRateLimitPolicy': (deps, args) => handleConfigSetProviderRateLimitPolicy(deps, args),
  'auth.startLogin': (deps, args) => handleAuthStartLogin(deps, args),
  'auth.respondPrompt': (deps, args) => handleAuthRespondPrompt(deps, args),
  'auth.cancelFlow': (deps, args) => handleAuthCancelFlow(deps, args),
  'auth.logout': (deps, args) => handleAuthLogout(deps, args),
  'auth.refreshLogin': (deps, args) => handleAuthRefreshLogin(deps, args),
  'auth.syncModels': (deps, args) => handleAuthSyncModels(deps, args),
  'auth.addAccount': (deps, args) => handleAuthAddAccount(deps, args),
  'auth.removeAccount': (deps, args) => handleAuthRemoveAccount(deps, args),
  'connections.upsert': (deps, args) => handleConnectionsUpsert(deps, args),
  'connections.remove': (deps, args) => handleConnectionsRemove(deps, args),
  'usageSharing.set': (deps, args) => handleUsageSharingSet(deps, args),
  'telemetry.report': (deps, args, ctx) => handleTelemetryReport(deps, args, ctx),
  'perf.sessionOpen': (deps, args, ctx) => handlePerfSessionOpen(deps, args, ctx),
  'hooks.create': (deps, args) => handleHooksCreate(deps, args),
  'hooks.update': (deps, args) => handleHooksUpdate(deps, args),
  'hooks.setEnabled': (deps, args) => handleHooksSetEnabled(deps, args),
  'hooks.remove': (deps, args) => handleHooksRemove(deps, args),
  'hooks.test': (deps, args) => handleHooksTest(deps, args),
  'models.favorites.add': (deps, args) => handleModelsFavoriteAdd(deps, args),
  'models.favorites.remove': (deps, args) => handleModelsFavoriteRemove(deps, args),
  'models.setDefault': (deps, args) => handleModelsSetDefault(deps, args),
  'models.setThinking': (deps, args) => handleModelsSetThinking(deps, args),
  'models.setDelegation': (deps, args) => handleModelsSetDelegation(deps, args),
  'plugins.assign': (deps, args) => handlePluginsAssign(deps, args),
  'plugins.skillWrite': (deps, args) => handlePluginsSkillWrite(deps, args),
  'plugins.skillCreate': (deps, args) => handlePluginsSkillCreate(deps, args),
  'plugins.skillMove': (deps, args) => handlePluginsSkillMove(deps, args),
  'plugins.skillRemove': (deps, args) => handlePluginsSkillRemove(deps, args),
  'plugins.skillRevert': (deps, args) => handlePluginsSkillRevert(deps, args),
  'plugins.create': (deps, args) => handlePluginsCreate(deps, args),
  'plugins.remove': (deps, args) => handlePluginsRemove(deps, args),
  'plugins.convertToPortable': (deps, args) => handlePluginsConvertToPortable(deps, args),
  'plugins.mcpWrite': (deps, args) => handlePluginsMcpWrite(deps, args),
  'environments.validate': (deps, args) => handleEnvironmentsValidate(deps, args),
  'environments.save': (deps, args) => handleEnvironmentsSave(deps, args),
  'environments.delete': (deps, args) => handleEnvironmentsDelete(deps, args),
  'environments.savePrompt': (deps, args) => handleEnvironmentsSavePrompt(deps, args),
  'system.restart': (_deps, args) => handleSystemRestart(args),
  'system.clearRateLimit': (_deps, args) => handleSystemClearRateLimit(args),
  'system.quotaRelease': (_deps, args) => handleSystemQuotaRelease(args),
  'system.quotaRestore': (_deps, args) => handleSystemQuotaRestore(args),
  'system.quotaHeldSend': (deps, args) => handleSystemQuotaHeldSend(deps, args),
  'system.quotaHeldDiscard': (deps, args) => handleSystemQuotaHeldDiscard(deps, args),
  'system.refreshUsage': (_deps, args) => handleSystemRefreshUsage(args),
  'system.redeemUsageReset': (_deps, args) => handleSystemRedeemUsageReset(args),
  'system.checkUpdate': handleSystemCheckUpdate,
  'system.applyUpdate': (_deps, args) => handleSystemApplyUpdate(args),
  'system.skipUpdate': (_deps, args) => handleSystemSkipUpdate(args),
  'system.checkClaudeCode': (_deps, args) => handleSystemCheckClaudeCode(args),
  'system.updateClaudeCode': (_deps, args) => handleSystemUpdateClaudeCode(args),
} satisfies MutateHandlerMap;

type AuditArgs = Record<string, unknown>;

/** Ops whose arguments carry secrets or personal data the audit event must not record. */
const AUDIT_REDACTORS: Partial<Record<MutateOp, (args: AuditArgs) => unknown>> = {
  'auth.respondPrompt': ({ flowId }) => ({ flowId }),
  'connections.upsert': ({ key: _key, ...safe }) => safe,
  'usageSharing.set': ({ enabled }) => ({ enabled }),
  'telemetry.report': ({ kind }) => ({ kind }),
  // A calendar file is up to 5 MB of someone's schedule: record its size, not its contents.
  'agenda.importIcs': ({ text, ...safe }) => ({ ...safe, ...(typeof text === 'string' ? { textLength: text.length } : {}) }),
};

function dropNoteText({ text: _privateText, ...safe }: AuditArgs): AuditArgs {
  return safe;
}

export function redactMutationAuditArgs(op: MutateOp, args: unknown): unknown {
  if (op === 'config.setPlatform') return { redacted: true };
  if (!args || typeof args !== 'object') return args;
  const redact = AUDIT_REDACTORS[op] ?? (op.startsWith('notes.') ? dropNoteText : undefined);
  return redact ? redact(args as AuditArgs) : args;
}

const NO_CALL_CONTEXT: UiCallContext = { client: null };

export function createUiService(deps: UiServiceDeps): UiService {
  const assistantSnapshots = new AssistantSnapshots(deps.bus);
  return {
    async query(scope, params) {
      const handler: QueryHandlerMap[typeof scope] | undefined = (queryHandlers as QueryHandlerMap)[scope];
      if (!handler) {
        return { ok: false, code: 'invalid-args', message: `Unknown query scope: ${scope}` };
      }
      try {
        const data = await handler(deps, params);
        return { ok: true, data };
      } catch (err: any) {
        const code = typeof err?.code === 'string' ? err.code : 'internal';
        return { ok: false, code, message: err?.message || String(err) };
      }
    },

    async mutate(op, args, ctx = NO_CALL_CONTEXT) {
      const handler: MutateHandlerMap[typeof op] | undefined = (mutateHandlers as MutateHandlerMap)[op];
      if (!handler) {
        return { ok: false, code: 'invalid-args', message: `Unknown mutate op: ${op}` };
      }
      let result: Result<any>;
      try {
        result = await handler(deps, args, ctx);
      } catch (err: any) {
        result = { ok: false, code: 'internal', message: err?.message || String(err) };
      }
      // Publish audit event before returning
      deps.bus.publish({
        type: 'ui.mutate-invoked',
        op,
        args: redactMutationAuditArgs(op, args),
        result: result.ok ? { ok: true } : { ok: false, code: (result as Err).code },
        client: ctx.client,
      });
      return result;
    },

    subscribe(filter) {
      return createSubscription(deps.bus, filter, assistantSnapshots);
    },

  };
}
