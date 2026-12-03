import type { SubagentModelEnvGetter } from '@core/agents/subagent/catalog.js';
import * as path from 'node:path';
import type {
  AgentSession,
  CreateAgentSessionRuntimeFactory,
  InlineExtension,
  Theme,
} from '@earendil-works/pi-coding-agent';
import { createLogger } from '@core/log.js';
import { getSettings } from '@core/settings.js';
import { loadPiSdk, type PiSdkModule } from '@core/pi-sdk.js';
import type { CodexQuotaReading } from '@core/codex-quota.js';
import type { PiSessionRequest } from './session-options.js';
import { ensureCompactionReserve } from './agent-dir.js';
import { createPiUiContext } from './ui-context.js';
import { createRuntimeSettings } from './runtime-settings.js';
import { createCortexExtensions } from './extensions.js';
import type { PiSubagentBridge } from './subagent-bridge.js';
import type { OpenBundledMcpServer } from './mcp-bridge.js';
import { applyRuntimeKeys } from './providers-config.js';
import { piAuthPath } from './defaults.js';

const log = createLogger('pi-runtime');

/** One record off the PI session's event stream (or a UI request the host raised on its behalf). */
export type PiRawEvent = Record<string, unknown> & { type: string };

/** The slice of PI's AgentSession a PISession drives. Narrow so tests can fake it.
 *  The optional members are only inspected by the SDK smoke runner, so a fake may omit them. */
export type PiAgentSessionLike = Pick<
  AgentSession, 'sessionId' | 'sessionFile' | 'isStreaming' | 'prompt' | 'steer' | 'abort' | 'compact' | 'getSessionStats'
> & Partial<Pick<AgentSession, 'agent' | 'settingsManager' | 'getContextUsage' | 'isCompacting' | 'model' | 'sessionManager'>>;

export interface PiRuntimeHandle {
  readonly session: PiAgentSessionLike;
  /** Answer a blocking extension dialog by request id. False when nothing waits on that id. */
  respondToUi(id: string, payload: Record<string, unknown>): boolean;
  /** Re-point the live runtime at another transcript. */
  switchSession(sessionPath: string): Promise<{ cancelled: boolean }>;
  /** Run shutdown handlers and release the session. Idempotent. */
  dispose(): Promise<void>;
}

export interface PiRuntimeCallbacks {
  onEvent(event: PiRawEvent): void;
  /** Provider quota read off response headers; set only for runs that report quota. */
  onProviderQuota?(reading: CodexQuotaReading): void;
  /** Whether the current turn stops at its next tool boundary, and why; set only for runs the host
   *  can stop. */
  quotaStop?(): string | null;
  /** The session's own turn was quota-stopped for `reason`; PI aborts it next. */
  onQuotaStop?(reason: string): void;
}

/** Host-owned collaborators a session's extensions need but the adapter may not import (D10).
 *  Separate from `PiRuntimeCallbacks`, which is about events this session produces. */
export interface PiHostCollaborators {
  subagent?: PiSubagentBridge;
  openBundledMcpServer?: OpenBundledMcpServer;
  getSubagentModelEnv?: SubagentModelEnvGetter;
}

/** Builds the runtime for one session. The adapter's injection seam: tests substitute a fake.
 *  `collaborators` is optional so every existing fake factory keeps its two-argument shape. */
export type PiRuntimeFactory = (
  request: PiSessionRequest,
  callbacks: PiRuntimeCallbacks,
  collaborators?: PiHostCollaborators,
) => Promise<PiRuntimeHandle>;

/** PI's thinking level union, taken from its own model resolver (the type is not re-exported). */
type ThinkingLevel = NonNullable<ReturnType<PiSdkModule['resolveCliModel']>['thinkingLevel']>;

const THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** PI publishes its theme through a process-global that `initTheme` fills; there is no exported
 *  getter, so this mirrors the lookup the SDK's own UI contexts perform. */
const THEME_KEY = Symbol.for('@earendil-works/pi-coding-agent:theme');

function ensureTheme(sdk: PiSdkModule): Theme {
  const globals = globalThis as Record<symbol, unknown>;
  if (!globals[THEME_KEY]) sdk.initTheme('dark', false);
  return globals[THEME_KEY] as Theme;
}

function thinkingLevel(request: PiSessionRequest): ThinkingLevel | undefined {
  if (!request.thinking) return undefined;
  if (THINKING_LEVELS.has(request.thinking)) return request.thinking as ThinkingLevel;
  log.warn(`Ignoring unknown PI thinking level '${request.thinking}' for session ${request.sessionKey}`);
  return undefined;
}

function openSessionManager(sdk: PiSdkModule, request: PiSessionRequest) {
  if (request.sessionPath) return sdk.SessionManager.open(request.sessionPath, request.sessionDir);
  return sdk.SessionManager.create(request.cwd, request.sessionDir);
}

/**
 * Model selection follows PI's own CLI resolver so `provider/model[:thinking]` patterns, fuzzy
 * matches and the "no model" fallback behave exactly as `pi --provider X --model Y` did. A
 * resolver error is fatal: a session with no usable model cannot serve a turn.
 */
function resolveModel(
  sdk: PiSdkModule,
  request: PiSessionRequest,
  modelRuntime: Parameters<PiSdkModule['resolveCliModel']>[0]['modelRuntime'],
): { model: ReturnType<PiSdkModule['resolveCliModel']>['model']; thinking: ThinkingLevel | undefined } {
  const thinking = thinkingLevel(request);
  if (!request.model) return { model: undefined, thinking };
  const resolved = sdk.resolveCliModel({
    cliProvider: request.provider ?? undefined,
    cliModel: request.model,
    cliThinking: thinking,
    modelRuntime,
  });
  if (resolved.error) throw new Error(resolved.error);
  if (resolved.warning) log.warn(`PI model resolution for ${request.sessionKey}: ${resolved.warning}`);
  // The catalog belongs to the adapter, but a benchmark's frozen output cap belongs only to
  // this session. Copy the resolved model: never mutate either the file or the SDK catalog.
  const model = resolved.model && request.benchmarkMaxOutputTokens !== undefined
    ? { ...resolved.model, maxTokens: request.benchmarkMaxOutputTokens }
    : resolved.model;
  return { model, thinking: thinking ?? resolved.thinkingLevel };
}

async function createRuntimeServices(
  sdk: PiSdkModule,
  request: PiSessionRequest,
  extensions: InlineExtension[],
  cwd: string,
  agentDir: string,
) {
  // Before the manager reads the file: Pi has no setter for the compaction reserve.
  ensureCompactionReserve(getSettings().piCompactReserveTokens, { agentDir });
  const settingsManager = createRuntimeSettings(sdk, cwd, agentDir);
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: piAuthPath(agentDir),
    modelsPath: path.join(agentDir, 'models.json'),
    allowModelNetwork: false,
  });
  await applyRuntimeKeys(modelRuntime, agentDir);
  return sdk.createAgentSessionServices({
    cwd, agentDir, settingsManager, modelRuntime,
    resourceLoaderOptions: {
      additionalSkillPaths: request.skillPaths,
      extensionFactories: extensions,
      systemPrompt: request.systemPrompt ?? undefined,
      appendSystemPrompt: request.appendSystemPrompt,
      noContextFiles: request.noContextFiles,
    },
  });
}

function runtimeFactory(
  sdk: PiSdkModule,
  request: PiSessionRequest,
  extensions: InlineExtension[],
): CreateAgentSessionRuntimeFactory {
  return async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createRuntimeServices(sdk, request, extensions, cwd, agentDir);
    const diagnostics = [
      ...services.diagnostics,
      ...services.resourceLoader.getExtensions().errors.map(({ path: extensionPath, error }) => ({
        type: 'error' as const,
        message: `Failed to load extension "${extensionPath}": ${error}`,
      })),
    ];
    const { model, thinking } = resolveModel(sdk, request, services.modelRuntime);
    const created = await sdk.createAgentSessionFromServices({
      services, sessionManager, sessionStartEvent, model, thinkingLevel: thinking,
    });
    return { ...created, services, diagnostics };
  };
}

/**
 * Create the PI session for one Cortex session, in this process.
 *
 * A session runtime over the transcript, Cortex's extensions loaded as inline factories,
 * extensions bound to a UI context that turns dialogs into `extension_ui_request` records, and
 * every session event forwarded to the caller. Re-binding after a transcript switch is owned
 * here too.
 */
export async function createPiRuntime(
  request: PiSessionRequest,
  callbacks: PiRuntimeCallbacks,
  collaborators: PiHostCollaborators = {},
): Promise<PiRuntimeHandle> {
  const sdk = await loadPiSdk();
  const ui = createPiUiContext((record) => callbacks.onEvent(record), ensureTheme(sdk));
  const extensions = createCortexExtensions(request, {
    subagent: collaborators.subagent,
    openBundledMcpServer: collaborators.openBundledMcpServer,
    getSubagentModelEnv: collaborators.getSubagentModelEnv,
    onProviderQuota: callbacks.onProviderQuota,
    quotaStop: callbacks.quotaStop ? () => callbacks.quotaStop!() : undefined,
    onQuotaStop: (reason) => callbacks.onQuotaStop?.(reason),
    // A subagent's events reach the parent's stream as one raw record per event, no codec in between.
    onSubagentEvent: (notice) => callbacks.onEvent({ type: 'cortex_subagent_event', notice }),
    // Spend travels its own record rather than riding the transcript channel: the parser turns it
    // into a cost_record, and the transcript never renders it.
    onSubagentUsage: (report) => callbacks.onEvent({ type: 'cortex_subagent_usage', report }),
  });
  const sessionManager = openSessionManager(sdk, request);
  const runtime = await sdk.createAgentSessionRuntime(runtimeFactory(sdk, request, extensions), {
    cwd: sessionManager.getCwd(),
    agentDir: request.agentDir,
    sessionManager,
  });
  for (const diagnostic of runtime.diagnostics) {
    const line = `PI session ${request.sessionKey}: ${diagnostic.message}`;
    if (diagnostic.type === 'error') log.error(line);
    else if (diagnostic.type === 'warning') log.warn(line);
    else log.info(line);
  }
  if (runtime.modelFallbackMessage) log.warn(`PI session ${request.sessionKey}: ${runtime.modelFallbackMessage}`);

  let unsubscribe: (() => void) | undefined;
  const bind = async (): Promise<void> => {
    const session = runtime.session;
    await session.bindExtensions({
      uiContext: ui.ui,
      mode: 'rpc',
      onError: (error) => callbacks.onEvent({
        type: 'extension_error', extensionPath: error.extensionPath, event: error.event, error: error.error,
      }),
    });
    unsubscribe?.();
    unsubscribe = session.subscribe((event) => callbacks.onEvent(event as PiRawEvent));
  };
  runtime.setRebindSession(bind);
  await bind();

  let disposed = false;
  return {
    get session() { return runtime.session; },
    respondToUi: (id, payload) => ui.respond(id, payload),
    switchSession: (sessionPath) => runtime.switchSession(sessionPath),
    async dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      ui.cancelAll();
      await runtime.dispose();
    },
  };
}
