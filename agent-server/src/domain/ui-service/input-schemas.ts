import { platformSettingsInput } from '@core/platform-settings-spec.js';
export { platformSettingsInput } from '@core/platform-settings-spec.js';

import { z } from 'zod';
import type { EngineSelection, ModelRef } from '@domain/agents/engine-selection.js';
import { RESET_PROVIDERS } from '@domain/costs/reset-account.js';
import { sessionsSetStarredInput, sessionsRenameInput } from './session-metadata-schemas.js';
export { sessionsSetStarredInput, sessionsRenameInput } from './session-metadata-schemas.js';
import { t } from '@core/i18n.js';
import { WebTelemetryReportSchema } from '@domain/telemetry/schema.js';
import { SETTINGS_SPEC, STOP_WINDOW_TYPES } from '@core/settings-spec.js';
import {
  CUSTOM_PROVIDER_APIS,
  CUSTOM_PROVIDER_NAME_RE,
} from '@domain/pi-providers/custom-provider-model.js';
import {
  sessionsListInput,
  sessionsWindowInput,
  sessionsGetInput,
  sessionsSearchInput,
  sessionsTranscriptInput,
  sessionsSubagentTranscriptInput,
  sessionsDebugDetailsInput,
  sessionsPendingInteractionInput,
  sessionsCacheHeatInput,
  schedulesListInput,
  boardsListInput,
  boardsGetInput,
  boardsDecisionsInput,
  boardsStyleInput,
  executionsListInput,
  executionsGetInput,
  waitpointsListInput,
  monitorsListInput,
  memoryTreeInput,
  memoryFileInput,
  approvalsListInput,
  issuesListInput,
  notesListInput,
} from './query-input-schemas.js';
import {
  agendaListInput, agendaGetInput, agendaTasksInput, agendaSettingsInput, agendaRecentRemindersInput, agendaExportIcsInput,
  agendaAddInput, agendaUpdateInput, agendaRemoveInput, agendaUpdateSettingsInput, agendaImportIcsInput,
} from './agenda-input-schemas.js';
export {
  agendaListInput, agendaGetInput, agendaTasksInput, agendaSettingsInput, agendaRecentRemindersInput, agendaExportIcsInput,
  agendaAddInput, agendaUpdateInput, agendaRemoveInput, agendaUpdateSettingsInput, agendaImportIcsInput,
} from './agenda-input-schemas.js';
export {
  sessionsListInput,
  sessionsWindowInput,
  sessionsGetInput,
  sessionsSearchInput,
  sessionsTranscriptInput,
  sessionsSubagentTranscriptInput,
  sessionsDebugDetailsInput,
  sessionsPendingInteractionInput,
  sessionsCacheHeatInput,
  schedulesListInput,
  boardsListInput,
  boardsGetInput,
  boardsDecisionsInput,
  boardsStyleInput,
  executionsListInput,
  executionsGetInput,
  waitpointsListInput,
  monitorsListInput,
  memoryTreeInput,
  memoryFileInput,
  approvalsListInput,
  issuesListInput,
  notesListInput,
};

// ── Query input schemas ───────────────────────────────────────────

export const projectsListInput = z.object({});

export const costSummaryInput = z.object({
  projectId: z.string().nullish(),
});

const statsRange = z.enum(['24h', '7d', '30d', '90d']);

export const statsUsageInput = z.object({
  range: statsRange,
  page: z.number().int().min(0).max(400).optional(),
  projectId: z.string().nullish(),
});

export const statsToolsInput = statsUsageInput.extend({
  kind: z.enum(['tool', 'skill', 'mcp']).optional(),
});

export const statsQuotaWindowsInput = z.object({
  provider: z.string().nullish(),
  route: z.string().nullish(),
});

export const configGetInput = z.object({});

export const authStatusInput = z.object({});

export const authFlowStateInput = z.object({
  flowId: z.string().min(1),
});


// usageSharing.get / usageSharing.set — the aistatus.cc leaderboard opt-in. Shape gate only; the
// name and email rule lives in usageSharingIssues() with the writer it guards.
export const usageSharingGetInput = z.object({});

export const usageSharingSetInput = z.object({
  enabled: z.boolean(),
  name: z.string().trim().optional(),
  org: z.string().trim().optional(),
  email: z.string().trim().optional(),
});

// telemetry.info / telemetry.report — anonymous product telemetry. The report payload is the
// shared wire schema; the server redacts and folds it in.
export const telemetryInfoInput = z.object({});
export const telemetryReportInput = WebTelemetryReportSchema;

// perf.sessionOpen — how long opening a session took on one client. Written to the server log only;
// it is not part of the anonymous telemetry.
const perfMs = z.number().nonnegative().max(600_000);
export const perfSessionOpenInput = z.object({
  sessionId: z.string().min(1).max(128),
  /** Selecting the session → its transcript rows on screen. */
  totalMs: perfMs,
  /** The transcript request inside that span; absent when none ran (a cached transcript). */
  transcriptMs: perfMs.optional(),
  /** A transcript was already cached when the session was selected. */
  cached: z.boolean(),
  rows: z.number().int().nonnegative().max(1_000_000),
  /** Main-thread long tasks in the span; absent where the platform does not report them. */
  longTaskMs: perfMs.optional(),
});

// models.catalog — discover selectable models and the connections that serve them.
export const modelsCatalogInput = z.object({});

export const machinesListInput = z.object({});

// ── fs.* — browse directories on the server host or a connected device (path picker) ──

/** Most paths one session may hold in its authorized list. */
export const MAX_ALLOWED_PATHS = 50;

/** A device name as `fs.*` and authorized paths take it; absent means the server host. */
const deviceNameInput = z.string().min(1).optional();

export const fsListInput = z.object({
  device: deviceNameInput,
  /** Absolute path on that machine; `~` and `~/…` start at its home directory. */
  path: z.string().min(1),
  /** Include dot-entries. Omitted → false. */
  showHidden: z.boolean().optional(),
});

export const fsRecentInput = z.object({});

/** Record a path the user just picked, at the top of the shared recent list. */
export const fsTouchRecentInput = z.object({
  device: deviceNameInput,
  path: z.string().min(1),
  kind: z.enum(['dir', 'file']),
});

/** One path a clean session may use outside its workspace. */
export const allowedPathInput = z.object({
  device: deviceNameInput,
  /** Absolute path on that machine (`~` is expanded when the path is checked). */
  path: z.string().min(1),
  /** Write access; false means read only. */
  write: z.boolean(),
});

const allowedPathsInput = z.array(allowedPathInput).max(MAX_ALLOWED_PATHS);

export const machineDetailInput = z.object({
  /** Machine name as registered in machines.json. */
  machine: z.string().min(1),
});

export const skillsListInput = z.object({});

/** A live session (its own agent and board binding), or a draft about to run `agentName`. */
export const skillsSessionInput = z.object({
  sessionId: z.string().min(1).optional(),
  agentName: z.string().min(1).nullable().optional(),
});

export const pluginsListInput = z.object({});

export const environmentsListInput = z.object({});

export const systemDaemonStatusInput = z.object({});

export const systemRateLimitStatusInput = z.object({});

export const systemUsageStatusInput = z.object({});

export const systemQuotaGateInput = z.object({});

export const systemNoticesInput = z.object({ limit: z.number().int().positive().max(50).optional() });

export const systemUpdateStatusInput = z.object({});

export const systemVersionInput = z.object({});

export const systemClaudeCodeInput = z.object({});

// ── Mutate input schemas ──────────────────────────────────────────

/** An account connection id; absent or null is the provider's default login. */
const accountConnection = z.string().min(1).regex(CUSTOM_PROVIDER_NAME_RE).nullable().optional();

export const authStartLoginInput = z.object({
  backend: z.enum(['claude', 'pi']),
  provider: z.string().min(1),
  connection: accountConnection,
  authType: z.enum(['api_key', 'oauth']),
  noticeId: z.string().min(1).optional(),
});

// auth.addAccount — register an account under a label and start its first login; the id is derived
// from the label. auth.removeAccount — sign it out, then delete its directory and entry.
export const authAddAccountInput = z.object({
  backend: z.enum(['claude', 'pi']),
  label: z.string().trim().min(1).max(64),
  /** PI only: the provider the account signs in to. */
  provider: z.string().min(1).optional(),
  /** PI only: how the first login signs in; absent, OAuth where the provider offers it, else an API
   *  key. A Claude account always signs in with OAuth. */
  authType: z.enum(['api_key', 'oauth']).optional(),
});

export const authRemoveAccountInput = z.object({
  backend: z.enum(['claude', 'pi']),
  id: z.string().min(1).regex(CUSTOM_PROVIDER_NAME_RE),
});

export const authRespondPromptInput = z.object({
  flowId: z.string().min(1),
  value: z.string(),
  promptId: z.number().int().nonnegative().optional(),
});

export const authCancelFlowInput = z.object({
  flowId: z.string().min(1),
});

// auth.syncModels — add a favorite for each newly reachable route, and a default when none is set.
// Runs on its own after a login; this is the manual entry for a credential that predates it.
export const authSyncModelsInput = z.object({
  /** Limit the scan to one backend. Omitted → scan everything installed. */
  backend: z.enum(['claude', 'pi']).optional(),
});

// auth.refreshLogin — renew a subscription login's access token without running a conversation.
export const authRefreshLoginInput = z.object({
  backend: z.enum(['claude', 'pi']),
  provider: z.string().min(1),
  connection: accountConnection,
});

export const authLogoutInput = z.object({
  backend: z.enum(['claude', 'pi']),
  provider: z.string().min(1),
  connection: accountConnection,
  authType: z.enum(['api_key', 'oauth']),
});

// ── connections.* ─────────────────────────────────────────────────
// Settings edits the connections file directly: a Claude key or relay, a base-URL override of a
// built-in PI provider, or a custom PI provider. Shape gate only; the semantic rules (URL scheme,
// reserved and taken names, a Claude key being required) live with the editor, which names every
// issue at once. `key` omitted keeps the stored key. It is never sent back.
const connectionName = z.string().min(1).regex(CUSTOM_PROVIDER_NAME_RE);
const modelIds = z.array(z.string().min(1));

export const connectionsListInput = z.object({});

/** connections.endpoint — a built-in PI provider's own URL and Cortex's override of it. */
export const connectionsEndpointInput = z.object({ provider: connectionName });

export const connectionsUpsertInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('claude'),
    id: connectionName,
    label: z.string().optional(),
    baseUrl: z.string().optional(),
    authStyle: z.enum(['x-api-key', 'bearer']).optional(),
    billing: z.enum(['metered', 'subscription']).optional(),
    models: modelIds.optional(),
    key: z.string().optional(),
    create: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('pi-override'),
    provider: connectionName,
    baseUrl: z.string(),
    key: z.string().optional(),
    create: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('pi-custom'),
    provider: connectionName,
    api: z.enum(CUSTOM_PROVIDER_APIS),
    baseUrl: z.string(),
    models: modelIds.min(1),
    key: z.string().optional(),
    create: z.boolean().optional(),
  }),
]);

export const connectionsRemoveInput = z.object({
  backend: z.enum(['claude', 'pi']),
  id: connectionName,
});

// Presence/type guard only; deep name validation (traversal / reserved / separators) lives in
// ProjectStore.createProject so the rule has one source of truth.
export const projectsCreateInput = z.object({
  name: z.string(),
});

export const projectsDeleteInput = z.object({
  projectId: z.string().min(1),
});

export const sessionsDeleteInput = z.object({
  sessionId: z.string().min(1),
});

export const sessionsCreateInput = z.object({
  /** Project the new session belongs to. Omitted → the default project (handler fallback). */
  projectId: z.string().optional(),
});

export const sessionsSendInput = z.object({
  sessionId: z.string(),
  text: z.string(),
  /** Optional file attachments already uploaded to the server. */
  attachments: z.array(z.object({
    name: z.string(),
    path: z.string(),
    size: z.number(),
    mimeType: z.string(),
    type: z.enum(['image', 'video', 'file', 'view']),
  })).optional(),
});

export const sessionsCancelInput = z.object({
  sessionId: z.string(),
});

/** Resend an unsent message, or take it back to the composer of the device that asked. */
export const sessionsResolveUnsentInput = z.object({
  sessionId: z.string(),
  pendingId: z.string(),
  action: z.enum(['send', 'edit']),
});

export const sessionsCompactInput = z.object({
  sessionId: z.string(),
});

export const sessionsMarkReadInput = z.object({
  sessionId: z.string(),
});

// Bounded batch: the run list of one schedule, never "every session on the box".
export const sessionsMarkManyReadInput = z.object({
  sessionIds: z.array(z.string()).min(1).max(500),
});

// sessions.setAgent — which agent template (execution environment) the session runs as. "Follow the
// global default again" is sayable two ways, `null` and absent, because the browser client cannot
// say the first one: this project compiles without strictNullChecks, so the `| null` of an INFERRED
// schema type is stripped from the emitted declaration the web typechecks against. Both forms mean
// the same thing to the handler.
export const sessionsSetAgentInput = z.object({
  sessionId: z.string(),
  /** The agent template to run this session as — its execution environment. `null` or absent
   *  hands the session back to the global default agent. */
  agentName: z.string().min(1).nullable().optional(),
});

/** Complete engine choice. Backend-specific thinking and route validation belong to the domain. */
const engineSelectionShape = z.object({
  backend: z.enum(['claude', 'pi']),
  provider: z.string().min(1).nullable(),
  model: z.string().min(1),
  thinking: z.string().min(1).nullable(),
  connection: z.string().min(1).nullable(),
}).strict();
// Preserve required nullable fields in declarations even with strictNullChecks disabled.
export const engineSelectionInput = engineSelectionShape as z.ZodType<EngineSelection, EngineSelection>;

export const sessionsSetSelectionInput = z.object({
  sessionId: z.string(),
  selection: engineSelectionInput,
}).strict();

export const sessionsAnswerQuestionInput = z.object({
  requestId: z.string().min(1),
  answers: z.record(z.string(), z.string()),
  /** The session the card belongs to; lets a non-blocking ask be answered after a restart. */
  sessionId: z.string().min(1).optional(),
});

export const sessionsRespondPlanInput = z.object({
  requestId: z.string().min(1),
  approved: z.boolean(),
  feedback: z.string().optional(),
});

// sessions.respondDecision (send_decision cards): `message` is required for explain/revise and
// absent/ignored for approve — the pairing is re-checked in the handler.
export const sessionsRespondDecisionInput = z.object({
  sessionId: z.string().min(1),
  decisionId: z.string().min(1),
  action: z.enum(['approve', 'explain', 'revise']),
  /** Required for explain/revise; ignored for approve. */
  message: z.string().optional(),
});

/** Message identity keys an immutable snapshot of this media source. */
export const sessionsResolveMediaInput = z.object({
  sessionId: z.string().regex(/^[\w-]+$/),
  ts: z.string().min(1),
  src: z.string().min(1),
});

/** Args for `sessions.setAllowedPaths`: replace a clean session's authorized paths. The agent gets
 *  the new list on its next turn. Paths not already in the list must exist. */
export const sessionsSetAllowedPathsInput = z.object({
  sessionId: z.string().min(1),
  allowedPaths: allowedPathsInput,
});

/** Args for `sessions.cancelResume`: decline the auto-resume promised when a rate limit
 *  interrupted this session's turn. */
export const sessionsCancelResumeInput = z.object({
  sessionId: z.string(),
});

/** Args for `sessions.rewind` (message edit + rewind, desktop design 23 / mobile 7): replace the
 *  user message that opened `turnIndex` with `text`, rolling back every later turn and
 *  regenerating. Attachments of the original message are preserved server-side (the edit UI can
 *  neither add nor remove them). */
export const sessionsRewindInput = z.object({
  sessionId: z.string(),
  /** The transcript turn whose opening user message is being edited. */
  turnIndex: z.number().int().min(0),
  /** The edited message text (non-empty). */
  text: z.string().min(1),
});

export const sessionsCreateAndSendInput = z.object({
  /** Project the new session belongs to. */
  projectId: z.string(),
  /** The agent template — the environment — the new session runs as. Omitted → whatever the
   *  global default agent is. Applied at creation, so the first turn already runs in it. */
  agentName: z.string().min(1).optional(),
  /** Complete engine choice applied before the first turn. Omitted → system default. */
  selection: engineSelectionInput.optional(),
  /** Clean mode: the session works in its own folder without project context. Fixed for the
   *  session's life. Omitted → false. */
  clean: z.boolean().optional(),
  /** Paths outside the workspace the clean session may use; only valid with `clean`. Each must
   *  exist. Omitted → none. */
  allowedPaths: allowedPathsInput.optional(),
  /** First user message text. */
  text: z.string(),
  /** Temporary upload directory id (draft mode). Attachments were uploaded under this id
   *  rather than a real sessionId. The handler moves them to the new session's dir. */
  draftUploadId: z.string().uuid().optional(),
  /** Optional file attachments. */
  attachments: z.array(z.object({
    name: z.string(),
    path: z.string(),
    size: z.number(),
    mimeType: z.string(),
    type: z.enum(['image', 'video', 'file']),
  })).optional(),
});

export const waitpointsCancelInput = z.object({
  waitpointId: z.string().min(1),
});

export const monitorsStopInput = z.object({
  monitorId: z.string().min(1),
});

export const executionsCancelInput = z.object({
  executionId: z.string(),
});

export const scheduleActionInput = z.object({
  scheduleId: z.string(),
});

// schedules.add (DR-0018 §2.1 7c). Field-level zod + per-type required-field superRefine so the
// router rejects malformed input before the handler runs. intervalMs/delay are raw ms; dayOfWeek 0..6.
export const scheduleAddInput = z
  .object({
    type: z.enum(['interval', 'daily', 'weekly', 'once']),
    message: z.string().min(1),
    projectId: z.string().optional(),
    selection: engineSelectionInput.optional(),
    intervalMs: z.number().int().positive().optional(),
    time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    dayOfWeek: z.number().int().min(0).max(6).optional(),
    delay: z.number().int().positive().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === 'interval' && val.intervalMs === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['intervalMs'], message: t('ui.schedule.intervalRequired') });
    }
    if ((val.type === 'daily' || val.type === 'weekly') && val.time === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['time'], message: t('ui.schedule.timeRequired', { type: val.type }) });
    }
    if (val.type === 'weekly' && val.dayOfWeek === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dayOfWeek'], message: t('ui.schedule.dayOfWeekRequired') });
    }
    if (val.type === 'once' && val.delay === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delay'], message: t('ui.schedule.delayRequired') });
    }
  });

// schedules.update — a partial patch; per-type field-allowedness needs the persisted task, so it
// lives in the handler (handleUpdateSchedule), not here. Value shapes mirror scheduleAddInput.
export const scheduleUpdateInput = z.object({
  scheduleId: z.string(),
  message: z.string().min(1).optional(),
  projectId: z.string().optional(),
  selection: engineSelectionInput.optional(),
  intervalMs: z.number().int().positive().optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
});

const FORBIDDEN_PROVIDER_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_PROVIDER_KEY_LENGTH = 120;

const settingTypeSchemas = {
  boolean: z.boolean(),
  number: z.number().finite(),
  'number|null': z.number().finite().nullable(),
  'string[]': z.array(z.string()),
  'string|null': z.string().nullable(),
} as const;

// providerRateLimits is not writable through config.set; it has its own mutation.
type WritableSettingKey = Exclude<keyof typeof SETTINGS_SPEC, 'providerRateLimits'>;
type WritableSettingSpec = (typeof SETTINGS_SPEC)[WritableSettingKey];

type SettingsShape = {
  [K in WritableSettingKey]:
    (typeof settingTypeSchemas)[(typeof SETTINGS_SPEC)[K]['type']];
};

function settingSchema(spec: WritableSettingSpec): z.ZodTypeAny {
  const base = settingTypeSchemas[spec.type];
  if (!('validate' in spec) || typeof spec.validate !== 'function') return base;
  return base.superRefine((value, ctx) => {
    const message = spec.validate(value as never);
    if (!message) return;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  });
}

const settingsShape = Object.fromEntries(
  (Object.entries(SETTINGS_SPEC) as [keyof typeof SETTINGS_SPEC, WritableSettingSpec][])
    .filter(([key]) => key !== 'providerRateLimits')
    .map(([key, spec]) => [key, settingSchema(spec)]),
) as unknown as Record<string, SettingsShape[WritableSettingKey]>;

function rejectUndefinedSettings(value: Record<string, unknown>, ctx: z.RefinementCtx): void {
  for (const [key, setting] of Object.entries(value)) {
    if (setting !== undefined) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message: 'setting must not be undefined',
    });
  }
}

const settingsValueInput = z.object(settingsShape).partial().strict()
  .superRefine(rejectUndefinedSettings);

// config.set: a discriminated union of the safely-writable sections. `budget` numbers must be
// finite and positive; `settings` accepts only finite,
// spec-typed partial overrides. Any section or settings key outside this union is rejected.
//
// `budget` targets the global limits by default, or one project's override when `project` is given.
// Overrides are pair-only (both limits or neither), so `value` is never partial. An ABSENT (or
// null) `value` means "clear this project's override" — meaningless, and destructive-looking,
// without a `project`, so that combination is rejected. Both `project` and `value` accept null as
// well as undefined because the generated tRPC client types collapse nullable optionals to
// `undefined`, while direct in-process callers naturally pass null.
export const configSetInput = z.discriminatedUnion('section', [
  z.object({
    section: z.literal('budget'),
    project: z.string().min(1).nullish(),
    value: z.object({
      daily_usd: z.number().finite().positive(),
      monthly_usd: z.number().finite().positive(),
    }).nullish(),
  }).superRefine((v, ctx) => {
    if (v.value == null && !v.project) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'a budget write without a value clears a per-project override and requires `project`',
      });
    }
  }),
  z.object({
    section: z.literal('settings'),
    value: settingsValueInput,
  }),
  // The language knob lives in config/preferences.json, not settings.json, and writing it also
  // switches the live server locale — so it is its own section rather than a settings key.
  z.object({
    section: z.literal('preferences'),
    value: z.object({
      lang: z.enum(['en', 'zh']),
    }),
  }),
]);

export const configSetProviderRateLimitPolicyInput = z.object({
  provider: z.string().trim().min(1).max(MAX_PROVIDER_KEY_LENGTH)
    .refine((value) => !FORBIDDEN_PROVIDER_KEYS.has(value), 'provider key is reserved'),
  windowType: z.string().trim().min(1).nullish(),
  windowLabel: z.string().trim().min(1).nullish(),
  /** The account (connection id) a window policy is for; absent or null: the default login. */
  account: z.string().trim().min(1).max(MAX_PROVIDER_KEY_LENGTH)
    .refine((value) => !FORBIDDEN_PROVIDER_KEYS.has(value), 'account key is reserved').nullish(),
  enabled: z.boolean(),
  threshold: z.union([z.number().finite().gt(0).lte(1), z.null()]).optional(),
  /** Five-hour windows only (`five_hour`, `codex_primary`). Absent keeps the current stop threshold; null removes it. */
  stopThreshold: z.union([z.number().finite().gt(0).lte(1), z.null()]).optional(),
}).superRefine((value, ctx) => {
  if (value.stopThreshold !== undefined && !STOP_WINDOW_TYPES.has(value.windowType ?? '')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stopThreshold'], message: 'stopThreshold applies only to five_hour and codex_primary windows' });
  }
  if (value.windowLabel && !value.windowType) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['windowType'], message: 'windowType is required when windowLabel is set' });
  }
  if (value.account && !value.windowType) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['windowType'], message: 'windowType is required when account is set' });
  }
});

// ── hooks.* ───────────────────────────────────────────────────────
// The declarative hook registry. `hooks.list` is unparameterised; the write ops take a FLAT draft
// (one field per form control) that mutate/hooks.ts reassembles into the nested declaration.
// Two fields are absent by construction rather than rejected at runtime: `version` (a forged CalVer
// would make the next hook sync treat a user file as shipped and overwrite it) and `blocking`
// (wired to the two shipped webhook hooks, meaningless on a hand-made entry).

export const hooksListInput = z.object({});

const hookFilterValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const hookDraftShape = {
  event: z.string().min(1),
  matcher: z.string().optional(),
  matcherFilters: z.record(z.string(), hookFilterValue).optional(),
  script: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  timeoutSec: z.number().finite().positive().optional(),
  backends: z.array(z.enum(['claude', 'pi'])).optional(),
  requiresTool: z.string().min(1).optional(),
  result: z.enum(['stdout-as-prompt', 'none']).optional(),
  enabled: z.boolean().optional(),
};

/** The loader requires exactly one of script/command; reject the other two shapes up front. */
function requireExactlyOneRun(
  val: { script?: string; command?: string },
  ctx: z.RefinementCtx,
): void {
  const hasScript = val.script !== undefined;
  const hasCommand = val.command !== undefined;
  if (hasScript === hasCommand) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['script'],
      message: t('ui.hook.exactlyOneRun'),
    });
  }
}

export const hooksCreateInput = z
  .object({ id: z.string().min(1), ...hookDraftShape })
  .superRefine(requireExactlyOneRun);

export const hooksUpdateInput = z
  .object({ id: z.string().min(1), ...hookDraftShape })
  .superRefine(requireExactlyOneRun);

export const hooksSetEnabledInput = z.object({
  id: z.string().min(1),
  enabled: z.boolean(),
});

export const hooksRemoveInput = z.object({
  id: z.string().min(1),
});

export const hooksTestInput = z.object({
  id: z.string().min(1),
  payload: z.string(),
});

// ── models.* ──────────────────────────────────────────────────────
export const modelRefInput = engineSelectionShape.pick({ backend: true, provider: true, model: true }) as z.ZodType<ModelRef, ModelRef>;

export const modelsFavoriteInput = z.object({
  backend: z.enum(['claude', 'pi']),
  provider: z.string().min(1).nullable().optional(),
  model: z.string().min(1),
}).strict();

type ModelsSetThinkingInput = { ref: ModelRef; thinking: string | null };
export const modelsSetThinkingInput = z.object({ ref: modelRefInput, thinking: z.string().nullable() }).strict() as
  z.ZodType<ModelsSetThinkingInput, ModelsSetThinkingInput>;

export const modelsSetDefaultInput = z.object({ selection: engineSelectionInput }).strict();

const modelPatternList = z.array(z.string().trim().min(1).max(200)).max(200);
export const modelsSetDelegationInput = z.object({
  allow: z.union([z.literal('all'), z.literal('favorites'), modelPatternList]),
  deny: modelPatternList,
}).strict();

const componentByteLength = (value: string): boolean => new TextEncoder().encode(value).byteLength <= 255;
const isSafeComponent = (value: string): boolean => value !== '.' && value !== '..'
  && !value.includes('/') && !value.includes('\\') && !value.includes('\0');
const pluginTargetName = z.string().max(240).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const pluginIdInput = z.string().min(1).refine(componentByteLength).refine(isSafeComponent);
const sha256HashInput = z.string().regex(/^[a-f0-9]{64}$/);

const pluginsAssignTargetInput = z.object({
  kind: z.literal('agent'),
  name: pluginTargetName,
  baseHash: sha256HashInput,
});

export const pluginsAssignInput = z.object({
  target: pluginsAssignTargetInput,
  pluginIds: z.array(pluginIdInput),
  acknowledgeMcp: z.boolean().optional(),
});

// plugins.skill* / plugins.create|remove|convertToPortable / plugins.mcp* — the authoring surface.
// The canonical Agent Skills name is the only accepted shape for both plugin ids and skill names:
// it is a single path component by construction, so nothing here can address a sibling directory.
const pluginCanonicalName = z.string().min(1).max(64).regex(/^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const pluginSkillTarget = { pluginId: pluginCanonicalName, skill: pluginCanonicalName };

export const pluginsSkillFileInput = z.object(pluginSkillTarget);

export const pluginsSkillWriteInput = z.object({
  ...pluginSkillTarget,
  content: z.string().max(512 * 1024),
  baseHash: sha256HashInput,
});

export const pluginsSkillCreateInput = z.object({
  ...pluginSkillTarget,
  description: z.string().min(1).max(1024),
});

export const pluginsSkillMoveInput = z.object({
  ...pluginSkillTarget,
  toPluginId: pluginCanonicalName,
  toSkill: pluginCanonicalName,
});

export const pluginsSkillRemoveInput = z.object(pluginSkillTarget);

export const pluginsSkillRevertInput = z.object(pluginSkillTarget);

export const pluginsCreateInput = z.object({
  id: pluginCanonicalName,
  description: z.string().max(1024).optional(),
});

export const pluginsRemoveInput = z.object({ id: pluginCanonicalName });

export const pluginsConvertInput = z.object({ id: pluginCanonicalName });

export const pluginsMcpReadInput = z.object({ pluginId: pluginCanonicalName });

/** A `null` secret means "keep what is on disk" — the browser never held the value to send back. */
const pluginSecretPatch = z.record(z.string().min(1).max(200), z.string().max(4096).nullable());

export const pluginsMcpWriteInput = z.object({
  pluginId: pluginCanonicalName,
  servers: z.array(z.object({
    name: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
    type: z.enum(['stdio', 'streamable-http', 'sse']),
    command: z.string().max(1024).optional(),
    args: z.array(z.string().max(1024)).max(64).optional(),
    cwd: z.string().max(1024).optional(),
    url: z.string().max(2048).optional(),
    env: pluginSecretPatch.optional(),
    headers: pluginSecretPatch.optional(),
  })).max(32),
  baseHash: sha256HashInput,
});

// environments.get / validate / save / delete — the environment editing surface. The name pattern
// mirrors the environment writer's: the filename IS the identity, so anything that could escape the
// config directory is rejected before it reaches the writer.
const environmentName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);

export const environmentsGetInput = z.object({
  name: environmentName,
});

export const environmentsValidateInput = z.object({
  name: environmentName,
  body: z.record(z.string(), z.unknown()),
});

export const environmentsSaveInput = z.object({
  name: environmentName,
  body: z.record(z.string(), z.unknown()),
  /** Absent creates (the file must not exist); present is the hash the editor loaded, which the
   *  writer compares against disk to reject a save made under a stale editor. */
  baseHash: z.string().optional(),
});

/** The default environment (`main`) is refused: every conversation falls back to it. */
export const environmentsDeleteInput = z.object({
  name: environmentName,
});

/** Replaces the environment's whole system prompt; empty text means the backend default. */
export const environmentsSavePromptInput = z.object({
  name: environmentName,
  text: z.string().max(65_536),
});

export const approvalsApproveInput = z.object({
  id: z.string(),
});

// issues.handle / issues.delete — take the target issue off the project's ISSUES.md list.
export const issueActionInput = z.object({
  projectId: z.string(),
  id: z.string(),
});

// `error` as a function so the message follows the locale at validation time, not at module load.
const noteTextInput = z.string().trim().min(1).max(1000).refine((text) => !/[\r\n]/.test(text), {
  error: () => t('ui.note.oneLine'),
});

export const noteAddInput = z.object({
  projectId: z.string(),
  text: noteTextInput,
});

export const noteUpdateInput = noteAddInput.extend({ id: z.string() });

export const noteSetCompletedInput = z.object({
  projectId: z.string(),
  id: z.string(),
  completed: z.boolean(),
});

export const noteActionInput = z.object({
  projectId: z.string(),
  id: z.string(),
});

export const notesClearCompletedInput = z.object({
  projectId: z.string(),
});

export const approvalsRejectInput = z.object({
  id: z.string(),
  feedback: z.string().optional(),
});

// approvals.request (task b983): enqueue a high-privilege operation for approval. `kind` is a
// CLOSED enum; the per-kind required field is enforced by superRefine so the router rejects
// malformed input before the handler runs. The handler constructs the entry's prose — the browser
// supplies only the enum + a machine name (sanitized handler-side), never raw markdown.
export const systemRestartInput = z.object({
  kind: z.enum(['soft', 'hard', 'force']),
});

export const systemClearRateLimitInput = z.object({
  /** A row's `key` clears that route alone; a bare provider clears every route of it; omit to clear
   *  everything. */
  provider: z.string().optional(),
});

export const systemRefreshUsageInput = z.object({});

const quotaKey = z.string().trim().min(1).max(MAX_PROVIDER_KEY_LENGTH);

/** Release an account's quota pause until `until` (epoch seconds), or until its blocking windows
 *  reset when absent. A null route clears a provider-wide outage. */
export const systemQuotaReleaseInput = z.object({
  provider: quotaKey,
  route: quotaKey.nullable(),
  until: z.number().int().positive().nullish(),
});

export const systemQuotaRestoreInput = z.object({ provider: quotaKey, route: quotaKey });

/** A session's held work: send it on now, or drop it. */
export const systemQuotaHeldInput = z.object({ sessionId: z.string().trim().min(1) });

export const systemRedeemUsageResetInput = z.object({
  provider: z.enum(RESET_PROVIDERS),
  /** One of the provider's accounts; absent or null, its default login. */
  connection: accountConnection,
  /** Banked reset to spend; omit for the one the account offers next, else the one expiring first. */
  creditId: z.string().min(1).optional(),
});

export const systemCheckUpdateInput = z.object({});

// The pending prompt is process-global (one server, one npm self-update), so neither decision
// carries a version: answering a prompt that is no longer pending returns accepted:false rather
// than applying a stale choice.
export const systemApplyUpdateInput = z.object({});

export const systemSkipUpdateInput = z.object({});

// The server updates its one local `claude`; nothing to choose.
export const systemCheckClaudeCodeInput = z.object({});

export const systemUpdateClaudeCodeInput = z.object({});

// approvals.request enqueues a high-privilege operation as a PENDING entry in
// PENDING_APPROVALS.md instead of executing it (task b983 — the Web settings "approval gate").
// The `kind` is a CLOSED enum and the server constructs ALL of the entry's prose; the browser
// cannot inject arbitrary markdown. Never runs the operation — a human/agent actions it after
// approval (mirrors approvals.approve, which also only flips the Status line).
export const approvalsRequestInput = z
  .object({
    kind: z.enum(['reconnect-platform', 'add-machine']),
    platform: z.enum(['slack', 'feishu']).optional(),
    machineName: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === 'reconnect-platform' && val.platform === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['platform'], message: 'platform is required for kind=reconnect-platform' });
    }
    if (val.kind === 'add-machine' && (val.machineName === undefined || val.machineName.trim() === '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['machineName'], message: t('ui.approval.machineNameRequired') });
    }
  });

// ── Keyed maps (one entry per QueryScope / MutateOp) ──────────────

export const queryInputSchemas = {
  'projects.list': projectsListInput,
  'sessions.list': sessionsListInput,
  'sessions.window': sessionsWindowInput,
  'sessions.get': sessionsGetInput,
  'sessions.search': sessionsSearchInput,
  'sessions.transcript': sessionsTranscriptInput,
  'sessions.subagentTranscript': sessionsSubagentTranscriptInput,
  'sessions.debugDetails': sessionsDebugDetailsInput,
  'sessions.pendingInteraction': sessionsPendingInteractionInput,
  'sessions.cacheHeat': sessionsCacheHeatInput,
  'schedules.list': schedulesListInput,
  'boards.list': boardsListInput,
  'boards.get': boardsGetInput,
  'boards.decisions': boardsDecisionsInput,
  'boards.style': boardsStyleInput,
  'executions.list': executionsListInput,
  'waitpoints.list': waitpointsListInput,
  'monitors.list': monitorsListInput,
  'agenda.list': agendaListInput,
  'agenda.get': agendaGetInput,
  'agenda.tasks': agendaTasksInput,
  'agenda.settings': agendaSettingsInput,
  'agenda.recentReminders': agendaRecentRemindersInput,
  'agenda.exportIcs': agendaExportIcsInput,
  'executions.get': executionsGetInput,
  'memory.tree': memoryTreeInput,
  'memory.file': memoryFileInput,
  'approvals.list': approvalsListInput,
  'issues.list': issuesListInput,
  'notes.list': notesListInput,
  'cost.summary': costSummaryInput,
  'stats.usage': statsUsageInput,
  'stats.tools': statsToolsInput,
  'stats.quotaWindows': statsQuotaWindowsInput,
  'config.get': configGetInput,
  'auth.status': authStatusInput,
  'auth.flowState': authFlowStateInput,
  'connections.list': connectionsListInput,
  'connections.endpoint': connectionsEndpointInput,
  'usageSharing.get': usageSharingGetInput,
  'telemetry.info': telemetryInfoInput,
  'models.catalog': modelsCatalogInput,
  'hooks.list': hooksListInput,
  'machines.list': machinesListInput,
  'machines.detail': machineDetailInput,
  'fs.list': fsListInput,
  'fs.recent': fsRecentInput,
  'skills.list': skillsListInput,
  'skills.session': skillsSessionInput,
  'plugins.list': pluginsListInput,
  'plugins.skillFile': pluginsSkillFileInput,
  'plugins.mcpRead': pluginsMcpReadInput,
  'environments.list': environmentsListInput,
  'environments.get': environmentsGetInput,
  'system.daemonStatus': systemDaemonStatusInput,
  'system.rateLimitStatus': systemRateLimitStatusInput,
  'system.quotaGate': systemQuotaGateInput,
  'system.usageStatus': systemUsageStatusInput,
  'system.notices': systemNoticesInput,
  'system.updateStatus': systemUpdateStatusInput,
  'system.version': systemVersionInput,
  'system.claudeCode': systemClaudeCodeInput,
} satisfies Record<string, z.ZodType>;

export const mutateInputSchemas = {
  'projects.create': projectsCreateInput,
  'projects.delete': projectsDeleteInput,
  'sessions.create': sessionsCreateInput,
  'sessions.delete': sessionsDeleteInput,
  'sessions.send': sessionsSendInput,
  'sessions.cancel': sessionsCancelInput,
  'sessions.resolveUnsent': sessionsResolveUnsentInput,
  'sessions.compact': sessionsCompactInput,
  'sessions.setAgent': sessionsSetAgentInput,
  'sessions.setSelection': sessionsSetSelectionInput,
  'sessions.createAndSend': sessionsCreateAndSendInput,
  'sessions.setStarred': sessionsSetStarredInput,
  'sessions.rename': sessionsRenameInput,
  'sessions.markRead': sessionsMarkReadInput,
  'sessions.markManyRead': sessionsMarkManyReadInput,
  'sessions.answerQuestion': sessionsAnswerQuestionInput,
  'sessions.respondPlan': sessionsRespondPlanInput,
  'sessions.respondDecision': sessionsRespondDecisionInput,
  'sessions.cancelResume': sessionsCancelResumeInput,
  'sessions.rewind': sessionsRewindInput,
  'sessions.resolveMedia': sessionsResolveMediaInput,
  'sessions.setAllowedPaths': sessionsSetAllowedPathsInput,
  'fs.touchRecent': fsTouchRecentInput,
  'executions.cancel': executionsCancelInput,
  'waitpoints.cancel': waitpointsCancelInput,
  'monitors.stop': monitorsStopInput,
  'agenda.add': agendaAddInput,
  'agenda.update': agendaUpdateInput,
  'agenda.remove': agendaRemoveInput,
  'agenda.updateSettings': agendaUpdateSettingsInput,
  'agenda.importIcs': agendaImportIcsInput,
  'schedules.pause': scheduleActionInput,
  'schedules.resume': scheduleActionInput,
  'schedules.remove': scheduleActionInput,
  'schedules.add': scheduleAddInput,
  'schedules.update': scheduleUpdateInput,
  'approvals.approve': approvalsApproveInput,
  'approvals.reject': approvalsRejectInput,
  'approvals.request': approvalsRequestInput,
  'issues.handle': issueActionInput,
  'issues.delete': issueActionInput,
  'notes.add': noteAddInput,
  'notes.update': noteUpdateInput,
  'notes.setCompleted': noteSetCompletedInput,
  'notes.delete': noteActionInput,
  'notes.clearCompleted': notesClearCompletedInput,
  'config.set': configSetInput,
  'config.setPlatform': platformSettingsInput,
  'config.setProviderRateLimitPolicy': configSetProviderRateLimitPolicyInput,
  'auth.startLogin': authStartLoginInput,
  'auth.respondPrompt': authRespondPromptInput,
  'auth.cancelFlow': authCancelFlowInput,
  'auth.logout': authLogoutInput,
  'auth.refreshLogin': authRefreshLoginInput,
  'auth.syncModels': authSyncModelsInput,
  'auth.addAccount': authAddAccountInput,
  'auth.removeAccount': authRemoveAccountInput,
  'connections.upsert': connectionsUpsertInput,
  'connections.remove': connectionsRemoveInput,
  'usageSharing.set': usageSharingSetInput,
  'telemetry.report': telemetryReportInput,
  'perf.sessionOpen': perfSessionOpenInput,
  'hooks.create': hooksCreateInput,
  'hooks.update': hooksUpdateInput,
  'hooks.setEnabled': hooksSetEnabledInput,
  'hooks.remove': hooksRemoveInput,
  'hooks.test': hooksTestInput,
  'models.favorites.add': modelsFavoriteInput,
  'models.favorites.remove': modelsFavoriteInput,
  'models.setDefault': modelsSetDefaultInput,
  'models.setThinking': modelsSetThinkingInput,
  'models.setDelegation': modelsSetDelegationInput,
  'plugins.assign': pluginsAssignInput,
  'plugins.skillWrite': pluginsSkillWriteInput,
  'plugins.skillCreate': pluginsSkillCreateInput,
  'plugins.skillMove': pluginsSkillMoveInput,
  'plugins.skillRemove': pluginsSkillRemoveInput,
  'plugins.skillRevert': pluginsSkillRevertInput,
  'plugins.create': pluginsCreateInput,
  'plugins.remove': pluginsRemoveInput,
  'plugins.convertToPortable': pluginsConvertInput,
  'plugins.mcpWrite': pluginsMcpWriteInput,
  'environments.validate': environmentsValidateInput,
  'environments.save': environmentsSaveInput,
  'environments.delete': environmentsDeleteInput,
  'environments.savePrompt': environmentsSavePromptInput,
  'system.restart': systemRestartInput,
  'system.clearRateLimit': systemClearRateLimitInput,
  'system.quotaRelease': systemQuotaReleaseInput,
  'system.quotaRestore': systemQuotaRestoreInput,
  'system.quotaHeldSend': systemQuotaHeldInput,
  'system.quotaHeldDiscard': systemQuotaHeldInput,
  'system.refreshUsage': systemRefreshUsageInput,
  'system.redeemUsageReset': systemRedeemUsageResetInput,
  'system.checkUpdate': systemCheckUpdateInput,
  'system.applyUpdate': systemApplyUpdateInput,
  'system.skipUpdate': systemSkipUpdateInput,
  'system.checkClaudeCode': systemCheckClaudeCodeInput,
  'system.updateClaudeCode': systemUpdateClaudeCodeInput,
} satisfies Record<string, z.ZodType>;
