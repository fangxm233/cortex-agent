import { platformSettingsInput } from '@core/platform-settings-spec.js';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, publicProcedure } from './trpc.js';
import {
  projectsListInput,
  projectsCreateInput,
  projectsDeleteInput,
  sessionsDeleteInput,
  sessionsListInput,
  sessionsWindowInput,
  sessionsGetInput,
  sessionsSearchInput,
  sessionsTranscriptInput,
  sessionsSubagentTranscriptInput,
  sessionsDebugDetailsInput,
  sessionsCreateInput,
  sessionsSendInput,
  sessionsCancelInput,
  sessionsResolveUnsentInput,
  sessionsCompactInput,
  sessionsSetAgentInput,
  sessionsSetSelectionInput,
  sessionsCreateAndSendInput,
  sessionsMarkReadInput,
  sessionsSetStarredInput,
  sessionsRenameInput,
  sessionsMarkManyReadInput,
  sessionsAnswerQuestionInput,
  sessionsRespondPlanInput,
  sessionsRespondDecisionInput,
  sessionsCancelResumeInput,
  sessionsRewindInput,
  sessionsResolveMediaInput,
  sessionsPendingInteractionInput,
  sessionsCacheHeatInput,
  schedulesListInput,
  boardsListInput,
  boardsGetInput,
  boardsDecisionsInput,
  boardsStyleInput,
  executionsListInput,
  waitpointsListInput,
  monitorsListInput,
  executionsGetInput,
  memoryTreeInput,
  memoryFileInput,
  approvalsListInput,
  approvalsApproveInput,
  approvalsRejectInput,
  approvalsRequestInput,
  issuesListInput,
  issueActionInput,
  notesListInput,
  noteAddInput,
  noteUpdateInput,
  noteSetCompletedInput,
  noteActionInput,
  notesClearCompletedInput,
  costSummaryInput,
  statsUsageInput,
  statsToolsInput,
  statsQuotaWindowsInput,
  executionsCancelInput,
  waitpointsCancelInput,
  monitorsStopInput,
  agendaListInput,
  agendaGetInput,
  agendaTasksInput,
  agendaSettingsInput,
  agendaRecentRemindersInput,
  agendaAddInput,
  agendaUpdateInput,
  agendaRemoveInput,
  agendaUpdateSettingsInput,
  agendaExportIcsInput,
  agendaImportIcsInput,
  scheduleActionInput,
  scheduleAddInput,
  scheduleUpdateInput,
  configGetInput,
  configSetInput,
  configSetProviderRateLimitPolicyInput,
  authStatusInput,
  authFlowStateInput,
  authStartLoginInput,
  authRespondPromptInput,
  authCancelFlowInput,
  authLogoutInput,
  authRefreshLoginInput,
  authSyncModelsInput,
  authAddAccountInput,
  authRemoveAccountInput,
  connectionsEndpointInput,
  connectionsListInput,
  connectionsUpsertInput,
  connectionsRemoveInput,
  usageSharingGetInput,
  usageSharingSetInput,
  telemetryInfoInput,
  telemetryReportInput,
  perfSessionOpenInput,
  hooksListInput,
  hooksCreateInput,
  hooksUpdateInput,
  hooksSetEnabledInput,
  hooksRemoveInput,
  hooksTestInput,
  modelsFavoriteInput,
  modelsSetDefaultInput,
  modelsSetThinkingInput,
  modelsSetDelegationInput,
  modelsCatalogInput,
  machinesListInput,
  fsListInput,
  fsRecentInput,
  fsTouchRecentInput,
  sessionsSetAllowedPathsInput,
  machineDetailInput,
  skillsListInput,
  skillsSessionInput,
  pluginsListInput,
  pluginsAssignInput,
  pluginsSkillFileInput,
  pluginsSkillWriteInput,
  pluginsSkillCreateInput,
  pluginsSkillMoveInput,
  pluginsSkillRemoveInput,
  pluginsSkillRevertInput,
  pluginsCreateInput,
  pluginsRemoveInput,
  pluginsConvertInput,
  pluginsMcpReadInput,
  pluginsMcpWriteInput,
  environmentsListInput,
  environmentsGetInput,
  environmentsValidateInput,
  environmentsSaveInput,
  environmentsDeleteInput,
  environmentsSavePromptInput,
  systemDaemonStatusInput,
  systemRateLimitStatusInput,
  systemQuotaGateInput,
  systemQuotaReleaseInput,
  systemQuotaRestoreInput,
  systemQuotaHeldInput,
  systemUsageStatusInput,
  systemVersionInput,
  systemNoticesInput,
  systemRestartInput,
  systemClearRateLimitInput,
  systemRefreshUsageInput,
  systemRedeemUsageResetInput,
  systemUpdateStatusInput,
  systemCheckUpdateInput,
  systemApplyUpdateInput,
  systemSkipUpdateInput,
  systemClaudeCodeInput,
  systemCheckClaudeCodeInput,
  systemUpdateClaudeCodeInput,
} from './input-schemas.js';
import type { queryInputSchemas, mutateInputSchemas } from './input-schemas.js';
import type {
  UiService,
  Result,
  Err,
  QueryScope,
  MutateOp,
  QueryParams,
  MutateArgs,
} from './types.js';

// ── Subscribe filter input (no keyed schema for subscribe; router-local) ──
const subscribeFilterInput = z.object({
  events: z.array(z.string()),
  projectId: z.string().nullish(),
  sessionId: z.string().nullish(),
});

// ── Result → value / Err → TRPCError ─────────────────────────────────────────────
// Domain Err.code strings emitted by ui-service handlers: 'not-found', 'invalid-args',
// 'invalid-name', 'already-terminal', 'already-exists', 'internal'. Map each to the closest tRPC code;
// preserve the original domain code as `cause` for downstream diagnostics.
const ERR_CODE_MAP: Record<string, TRPCError['code']> = {
  'not-found': 'NOT_FOUND',
  'invalid-args': 'BAD_REQUEST',
  'invalid-name': 'BAD_REQUEST',
  'invalid-notes-file': 'BAD_REQUEST',
  'already-terminal': 'CONFLICT',
  'already-exists': 'CONFLICT',
  conflict: 'CONFLICT',
  'backend-locked': 'CONFLICT',
  'session-running': 'CONFLICT',
  'not-available': 'BAD_REQUEST',
  'not_manageable': 'BAD_REQUEST',
  'runtime_unavailable': 'BAD_REQUEST',
  'logout_failed': 'INTERNAL_SERVER_ERROR',
  'internal': 'INTERNAL_SERVER_ERROR',
};

function mapErr(err: Err): TRPCError {
  return new TRPCError({
    code: ERR_CODE_MAP[err.code] ?? 'INTERNAL_SERVER_ERROR',
    message: err.message,
    cause: err,
  });
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.data;
  throw mapErr(result as Err);
}

// ── Procedure factories ───────────────────────────────────────────────────────────
// Each factory takes the CONCRETE zod schema (not an index into the keyed map) so tRPC
// infers input from one schema per call — this keeps per-procedure input types precise
// while avoiding a whole-union type instantiation on every procedure (which balloons tsc
// time and the emitted AppRouter .d.ts). The `Sch extends …[S]` bound rejects a schema that does
// not match its scope/op; the `as unknown as` casts remain because QueryParamMap / MutateArgsMap
// are derived from those same schemas, an equivalence TS cannot see through the generic scope/op.
function makeQuery<S extends QueryScope, Sch extends (typeof queryInputSchemas)[S]>(
  uiService: UiService,
  scope: S,
  schema: Sch,
) {
  return publicProcedure
    .input(schema)
    .query(async ({ input }) => unwrap(await uiService.query(scope, input as unknown as QueryParams<S>)));
}

function makeMutation<O extends MutateOp, Sch extends (typeof mutateInputSchemas)[O]>(
  uiService: UiService,
  op: O,
  schema: Sch,
) {
  return publicProcedure
    .input(schema)
    .mutation(async ({ input, ctx }) => unwrap(await uiService.mutate(
      op, input as unknown as MutateArgs<O>, { client: ctx.client ?? null },
    )));
}

// ── AppRouter ─────────────────────────────────────────────────────────────────────

function projectsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'projects.list', projectsListInput),
    create: makeMutation(service, 'projects.create', projectsCreateInput),
    delete: makeMutation(service, 'projects.delete', projectsDeleteInput),
  });
}

function sessionsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'sessions.list', sessionsListInput),
    window: makeQuery(service, 'sessions.window', sessionsWindowInput),
    get: makeQuery(service, 'sessions.get', sessionsGetInput),
    search: makeQuery(service, 'sessions.search', sessionsSearchInput),
    transcript: makeQuery(service, 'sessions.transcript', sessionsTranscriptInput),
    subagentTranscript: makeQuery(service, 'sessions.subagentTranscript', sessionsSubagentTranscriptInput),
    debugDetails: makeQuery(service, 'sessions.debugDetails', sessionsDebugDetailsInput),
    pendingInteraction: makeQuery(service, 'sessions.pendingInteraction', sessionsPendingInteractionInput),
    cacheHeat: makeQuery(service, 'sessions.cacheHeat', sessionsCacheHeatInput),
    create: makeMutation(service, 'sessions.create', sessionsCreateInput),
    delete: makeMutation(service, 'sessions.delete', sessionsDeleteInput),
    send: makeMutation(service, 'sessions.send', sessionsSendInput),
    cancel: makeMutation(service, 'sessions.cancel', sessionsCancelInput),
    resolveUnsent: makeMutation(service, 'sessions.resolveUnsent', sessionsResolveUnsentInput),
    compact: makeMutation(service, 'sessions.compact', sessionsCompactInput),
    setAgent: makeMutation(service, 'sessions.setAgent', sessionsSetAgentInput),
    setSelection: makeMutation(service, 'sessions.setSelection', sessionsSetSelectionInput),
    createAndSend: makeMutation(service, 'sessions.createAndSend', sessionsCreateAndSendInput),
    setStarred: makeMutation(service, 'sessions.setStarred', sessionsSetStarredInput),
    rename: makeMutation(service, 'sessions.rename', sessionsRenameInput),
    markRead: makeMutation(service, 'sessions.markRead', sessionsMarkReadInput),
    markManyRead: makeMutation(service, 'sessions.markManyRead', sessionsMarkManyReadInput),
    answerQuestion: makeMutation(service, 'sessions.answerQuestion', sessionsAnswerQuestionInput),
    respondPlan: makeMutation(service, 'sessions.respondPlan', sessionsRespondPlanInput),
    respondDecision: makeMutation(service, 'sessions.respondDecision', sessionsRespondDecisionInput),
    cancelResume: makeMutation(service, 'sessions.cancelResume', sessionsCancelResumeInput),
    rewind: makeMutation(service, 'sessions.rewind', sessionsRewindInput),
    resolveMedia: makeMutation(service, 'sessions.resolveMedia', sessionsResolveMediaInput),
    setAllowedPaths: makeMutation(service, 'sessions.setAllowedPaths', sessionsSetAllowedPathsInput),
  });
}

function schedulesRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'schedules.list', schedulesListInput),
    pause: makeMutation(service, 'schedules.pause', scheduleActionInput),
    resume: makeMutation(service, 'schedules.resume', scheduleActionInput),
    remove: makeMutation(service, 'schedules.remove', scheduleActionInput),
    add: makeMutation(service, 'schedules.add', scheduleAddInput),
    update: makeMutation(service, 'schedules.update', scheduleUpdateInput),
  });
}

function boardsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'boards.list', boardsListInput),
    get: makeQuery(service, 'boards.get', boardsGetInput),
    decisions: makeQuery(service, 'boards.decisions', boardsDecisionsInput),
    style: makeQuery(service, 'boards.style', boardsStyleInput),
  });
}

function waitpointsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'waitpoints.list', waitpointsListInput),
    cancel: makeMutation(service, 'waitpoints.cancel', waitpointsCancelInput),
  });
}

function monitorsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'monitors.list', monitorsListInput),
    stop: makeMutation(service, 'monitors.stop', monitorsStopInput),
  });
}

function agendaRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'agenda.list', agendaListInput),
    get: makeQuery(service, 'agenda.get', agendaGetInput),
    tasks: makeQuery(service, 'agenda.tasks', agendaTasksInput),
    settings: makeQuery(service, 'agenda.settings', agendaSettingsInput),
    recentReminders: makeQuery(service, 'agenda.recentReminders', agendaRecentRemindersInput),
    exportIcs: makeQuery(service, 'agenda.exportIcs', agendaExportIcsInput),
    add: makeMutation(service, 'agenda.add', agendaAddInput),
    update: makeMutation(service, 'agenda.update', agendaUpdateInput),
    remove: makeMutation(service, 'agenda.remove', agendaRemoveInput),
    updateSettings: makeMutation(service, 'agenda.updateSettings', agendaUpdateSettingsInput),
    importIcs: makeMutation(service, 'agenda.importIcs', agendaImportIcsInput),
  });
}

function executionsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'executions.list', executionsListInput),
    get: makeQuery(service, 'executions.get', executionsGetInput),
    cancel: makeMutation(service, 'executions.cancel', executionsCancelInput),
  });
}

function memoryRouter(service: UiService) {
  return router({
    tree: makeQuery(service, 'memory.tree', memoryTreeInput),
    file: makeQuery(service, 'memory.file', memoryFileInput),
  });
}

function approvalsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'approvals.list', approvalsListInput),
    approve: makeMutation(service, 'approvals.approve', approvalsApproveInput),
    reject: makeMutation(service, 'approvals.reject', approvalsRejectInput),
    request: makeMutation(service, 'approvals.request', approvalsRequestInput),
  });
}

function issuesRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'issues.list', issuesListInput),
    handle: makeMutation(service, 'issues.handle', issueActionInput),
    delete: makeMutation(service, 'issues.delete', issueActionInput),
  });
}

function notesRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'notes.list', notesListInput),
    add: makeMutation(service, 'notes.add', noteAddInput),
    update: makeMutation(service, 'notes.update', noteUpdateInput),
    setCompleted: makeMutation(service, 'notes.setCompleted', noteSetCompletedInput),
    delete: makeMutation(service, 'notes.delete', noteActionInput),
    clearCompleted: makeMutation(service, 'notes.clearCompleted', notesClearCompletedInput),
  });
}

function hooksRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'hooks.list', hooksListInput),
    create: makeMutation(service, 'hooks.create', hooksCreateInput),
    update: makeMutation(service, 'hooks.update', hooksUpdateInput),
    setEnabled: makeMutation(service, 'hooks.setEnabled', hooksSetEnabledInput),
    remove: makeMutation(service, 'hooks.remove', hooksRemoveInput),
    test: makeMutation(service, 'hooks.test', hooksTestInput),
  });
}

// Model catalog, favorites and the default engine choice.
function modelsRouter(service: UiService) {
  return router({
    catalog: makeQuery(service, 'models.catalog', modelsCatalogInput),
    favorites: router({
      add: makeMutation(service, 'models.favorites.add', modelsFavoriteInput),
      remove: makeMutation(service, 'models.favorites.remove', modelsFavoriteInput),
    }),
    setDefault: makeMutation(service, 'models.setDefault', modelsSetDefaultInput),
    setThinking: makeMutation(service, 'models.setThinking', modelsSetThinkingInput),
    setDelegation: makeMutation(service, 'models.setDelegation', modelsSetDelegationInput),
  });
}

function authRouter(service: UiService) {
  return router({
    status: makeQuery(service, 'auth.status', authStatusInput),
    flowState: makeQuery(service, 'auth.flowState', authFlowStateInput),
    startLogin: makeMutation(service, 'auth.startLogin', authStartLoginInput),
    respondPrompt: makeMutation(service, 'auth.respondPrompt', authRespondPromptInput),
    cancelFlow: makeMutation(service, 'auth.cancelFlow', authCancelFlowInput),
    logout: makeMutation(service, 'auth.logout', authLogoutInput),
    refreshLogin: makeMutation(service, 'auth.refreshLogin', authRefreshLoginInput),
    syncModels: makeMutation(service, 'auth.syncModels', authSyncModelsInput),
    addAccount: makeMutation(service, 'auth.addAccount', authAddAccountInput),
    removeAccount: makeMutation(service, 'auth.removeAccount', authRemoveAccountInput),
  });
}

// The connections Cortex stores itself — Claude keys and relays, PI base-URL overrides, custom PI
// providers. They have no login flow: they are defined, edited and deleted.
function connectionsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'connections.list', connectionsListInput),
    endpoint: makeQuery(service, 'connections.endpoint', connectionsEndpointInput),
    upsert: makeMutation(service, 'connections.upsert', connectionsUpsertInput),
    remove: makeMutation(service, 'connections.remove', connectionsRemoveInput),
  });
}

// The aistatus.cc public leaderboard opt-in. Only the choice and identity are read and written here.
function usageSharingRouter(service: UiService) {
  return router({
    get: makeQuery(service, 'usageSharing.get', usageSharingGetInput),
    set: makeMutation(service, 'usageSharing.set', usageSharingSetInput),
  });
}

function telemetryRouter(service: UiService) {
  return router({
    info: makeQuery(service, 'telemetry.info', telemetryInfoInput),
    report: makeMutation(service, 'telemetry.report', telemetryReportInput),
  });
}

function perfRouter(service: UiService) {
  return router({
    sessionOpen: makeMutation(service, 'perf.sessionOpen', perfSessionOpenInput),
  });
}

function systemRouter(service: UiService) {
  return router({
    daemonStatus: makeQuery(service, 'system.daemonStatus', systemDaemonStatusInput),
    rateLimitStatus: makeQuery(service, 'system.rateLimitStatus', systemRateLimitStatusInput),
    quotaGate: makeQuery(service, 'system.quotaGate', systemQuotaGateInput),
    usageStatus: makeQuery(service, 'system.usageStatus', systemUsageStatusInput),
    notices: makeQuery(service, 'system.notices', systemNoticesInput),
    restart: makeMutation(service, 'system.restart', systemRestartInput),
    clearRateLimit: makeMutation(service, 'system.clearRateLimit', systemClearRateLimitInput),
    quotaRelease: makeMutation(service, 'system.quotaRelease', systemQuotaReleaseInput),
    quotaRestore: makeMutation(service, 'system.quotaRestore', systemQuotaRestoreInput),
    quotaHeldSend: makeMutation(service, 'system.quotaHeldSend', systemQuotaHeldInput),
    quotaHeldDiscard: makeMutation(service, 'system.quotaHeldDiscard', systemQuotaHeldInput),
    refreshUsage: makeMutation(service, 'system.refreshUsage', systemRefreshUsageInput),
    redeemUsageReset: makeMutation(service, 'system.redeemUsageReset', systemRedeemUsageResetInput),
    updateStatus: makeQuery(service, 'system.updateStatus', systemUpdateStatusInput),
    checkUpdate: makeMutation(service, 'system.checkUpdate', systemCheckUpdateInput),
    applyUpdate: makeMutation(service, 'system.applyUpdate', systemApplyUpdateInput),
    skipUpdate: makeMutation(service, 'system.skipUpdate', systemSkipUpdateInput),
    version: makeQuery(service, 'system.version', systemVersionInput),
    claudeCode: makeQuery(service, 'system.claudeCode', systemClaudeCodeInput),
    checkClaudeCode: makeMutation(service, 'system.checkClaudeCode', systemCheckClaudeCodeInput),
    updateClaudeCode: makeMutation(service, 'system.updateClaudeCode', systemUpdateClaudeCodeInput),
  });
}

function costRouter(service: UiService) {
  return router({ summary: makeQuery(service, 'cost.summary', costSummaryInput) });
}

function statsRouter(service: UiService) {
  return router({
    usage: makeQuery(service, 'stats.usage', statsUsageInput),
    tools: makeQuery(service, 'stats.tools', statsToolsInput),
    quotaWindows: makeQuery(service, 'stats.quotaWindows', statsQuotaWindowsInput),
  });
}

function configRouter(service: UiService) {
  return router({
    get: makeQuery(service, 'config.get', configGetInput),
    set: makeMutation(service, 'config.set', configSetInput),
    setPlatform: makeMutation(service, 'config.setPlatform', platformSettingsInput),
    setProviderRateLimitPolicy: makeMutation(
      service,
      'config.setProviderRateLimitPolicy',
      configSetProviderRateLimitPolicyInput,
    ),
  });
}

function machinesRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'machines.list', machinesListInput),
    detail: makeQuery(service, 'machines.detail', machineDetailInput),
  });
}

function fsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'fs.list', fsListInput),
    recent: makeQuery(service, 'fs.recent', fsRecentInput),
    touchRecent: makeMutation(service, 'fs.touchRecent', fsTouchRecentInput),
  });
}

function skillsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'skills.list', skillsListInput),
    session: makeQuery(service, 'skills.session', skillsSessionInput),
  });
}

function pluginsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'plugins.list', pluginsListInput),
    assign: makeMutation(service, 'plugins.assign', pluginsAssignInput),
    skillFile: makeQuery(service, 'plugins.skillFile', pluginsSkillFileInput),
    skillWrite: makeMutation(service, 'plugins.skillWrite', pluginsSkillWriteInput),
    skillCreate: makeMutation(service, 'plugins.skillCreate', pluginsSkillCreateInput),
    skillMove: makeMutation(service, 'plugins.skillMove', pluginsSkillMoveInput),
    skillRemove: makeMutation(service, 'plugins.skillRemove', pluginsSkillRemoveInput),
    skillRevert: makeMutation(service, 'plugins.skillRevert', pluginsSkillRevertInput),
    create: makeMutation(service, 'plugins.create', pluginsCreateInput),
    remove: makeMutation(service, 'plugins.remove', pluginsRemoveInput),
    convertToPortable: makeMutation(service, 'plugins.convertToPortable', pluginsConvertInput),
    mcpRead: makeQuery(service, 'plugins.mcpRead', pluginsMcpReadInput),
    mcpWrite: makeMutation(service, 'plugins.mcpWrite', pluginsMcpWriteInput),
  });
}

function environmentsRouter(service: UiService) {
  return router({
    list: makeQuery(service, 'environments.list', environmentsListInput),
    get: makeQuery(service, 'environments.get', environmentsGetInput),
    validate: makeMutation(service, 'environments.validate', environmentsValidateInput),
    save: makeMutation(service, 'environments.save', environmentsSaveInput),
    delete: makeMutation(service, 'environments.delete', environmentsDeleteInput),
    savePrompt: makeMutation(service, 'environments.savePrompt', environmentsSavePromptInput),
  });
}

function subscribeProcedure(service: UiService) {
  return publicProcedure.input(subscribeFilterInput).subscription(async function* ({ input, signal }) {
    const sub = service.subscribe(input);
    signal?.addEventListener('abort', () => sub.close());
    try {
      for await (const event of sub) yield event;
    } finally {
      sub.close();
    }
  });
}

export function createAppRouter(service: UiService) {
  return router({
    projects: projectsRouter(service),
    sessions: sessionsRouter(service),
    schedules: schedulesRouter(service),
    boards: boardsRouter(service),
    executions: executionsRouter(service),
    waitpoints: waitpointsRouter(service),
    monitors: monitorsRouter(service),
    agenda: agendaRouter(service),
    memory: memoryRouter(service),
    approvals: approvalsRouter(service),
    issues: issuesRouter(service),
    notes: notesRouter(service),
    cost: costRouter(service),
    stats: statsRouter(service),
    config: configRouter(service),
    models: modelsRouter(service),
    auth: authRouter(service),
    connections: connectionsRouter(service),
    usageSharing: usageSharingRouter(service),
    telemetry: telemetryRouter(service),
    perf: perfRouter(service),
    hooks: hooksRouter(service),
    machines: machinesRouter(service),
    fs: fsRouter(service),
    skills: skillsRouter(service),
    plugins: pluginsRouter(service),
    environments: environmentsRouter(service),
    system: systemRouter(service),
    subscribe: subscribeProcedure(service),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;
