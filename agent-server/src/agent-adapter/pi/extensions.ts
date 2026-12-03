import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import type { CodexQuotaReading } from '@core/codex-quota.js';
import type { PiSessionRequest } from './session-options.js';
import type { SubagentNotice } from './event-parser.js';
import type { SubagentUsageReport } from './subagent.js';
import type { PiSubagentBridge } from './subagent-bridge.js';
import {
  installMcpBridge, createMcpBridgeDeps, type OpenBundledMcpServer,
} from './mcp-bridge.js';
import { installHookBridge } from './hook-bridge.js';
import { installToolShims } from './tool-shims.js';
import { installDescribedBash } from './bash-description.js';
import { bashOutputDir } from './bash-output-cap.js';
import { createQuotaProbe } from './quota-probe.js';
import { createQuotaStop, type QuotaStopCheck } from './quota-stop.js';
import { installImageFirst } from './image-first.js';
import type { SubagentModelEnvGetter } from '@core/agents/subagent/catalog.js';

export interface CortexExtensionHooks {
  getSubagentModelEnv?: SubagentModelEnvGetter;
  /** Receives every provider quota reading, from this session and from its nested children alike. */
  onProviderQuota?: (reading: CodexQuotaReading) => void;
  /** Whether this session's automatic turn stops at its next tool boundary (the quota stop), and
   *  why. Set only for runs the host can stop; nested children inherit the same check. */
  quotaStop?: QuotaStopCheck;
  /** Told why a turn of this session (not a child's) was stopped, just before PI aborts it. */
  onQuotaStop?: (reason: string) => void;
  /** Receives each event a subagent forwards for the parent's transcript. */
  onSubagentEvent?: (notice: SubagentNotice) => void;
  /** Receives each finished nested PI child's spend, so a child's tokens reach the cost ledger. */
  onSubagentUsage?: (report: SubagentUsageReport) => void;
  /** The daemon's subagent machinery — cross-backend children and background runs. Injected
   *  because it reaches the run registry and the delivery route (D10); left unset, the `agent`
   *  tool still delegates to nested PI children and refuses everything else. */
  subagent?: PiSubagentBridge;
  /** Builds the in-process Cortex bundle server. Injected because assembling one reaches the
   *  session registry and the subagent catalog (D10); unset ⇒ the session has no Cortex tools. */
  openBundledMcpServer?: OpenBundledMcpServer;
}

/** Take one copy of the supplied cache snapshot; never inherit old encoded directories. */
function sessionModelEnv(env: NodeJS.ProcessEnv, getSnapshot?: SubagentModelEnvGetter): NodeJS.ProcessEnv {
  let snapshot: Record<string, string> = {};
  try { snapshot = getSnapshot?.() ?? {}; } catch { /* directory hints may fall back */ }
  return {
    ...env,
    // Blank, not '[]': no Claude list handed down leaves the shipped table, an empty one lists none.
    CORTEX_SUBAGENT_CLAUDE_MODELS: snapshot.CORTEX_SUBAGENT_CLAUDE_MODELS ?? '',
    CORTEX_SUBAGENT_PI_MODELS: snapshot.CORTEX_SUBAGENT_PI_MODELS ?? '[]',
  };
}

/**
 * The Cortex extensions a session runs with, each closed over the session's request rather
 * than `process.env`: the MCP bridge (Cortex bundles in-process, plugin servers as independent
 * connections), the tool shims, bash with a description, image-first requests, the optional hook
 * bridge, the quota probe for runs that have somewhere to report to, and the quota stop for runs the
 * host can stop. The same quota reporter
 * reaches nested child sessions through the shims: a child's provider calls are the parent's spend,
 * and codex publishes quota only on real responses, so dropping the child's would starve the
 * reading.
 */
export function createCortexExtensions(
  request: PiSessionRequest,
  hooks: CortexExtensionHooks = {},
): InlineExtension[] {
  // Resolved once and handed to both probes — the session's own and the one the shims install on
  // inheriting children — so "does this run report quota" is decided in exactly one place.
  const reportQuota = request.reportsProviderQuota ? hooks.onProviderQuota : undefined;
  const modelEnv = sessionModelEnv(request.env, hooks.getSubagentModelEnv);
  const extensions: InlineExtension[] = [
    { name: 'cortex-image-first', factory: installImageFirst },
    {
      name: 'cortex-mcp-bridge',
      factory: (pi) => installMcpBridge(
        pi, createMcpBridgeDeps(modelEnv, request.pluginMcpServers, hooks.openBundledMcpServer),
      ),
    },
    {
      name: 'cortex-tool-shims',
      factory: (pi) => installToolShims(pi, modelEnv, {
        onSubagentEvent: hooks.onSubagentEvent,
        onSubagentUsage: hooks.onSubagentUsage,
        onProviderQuota: reportQuota,
        quotaStop: hooks.quotaStop,
        runForeignSubagent: hooks.subagent?.runForeignSubagent,
        startBackgroundSubagent: hooks.subagent?.startBackgroundSubagent,
        stopBackgroundSubagent: hooks.subagent?.stopBackgroundSubagent,
        checkDelegatedModel: hooks.subagent?.checkDelegatedModel,
        sessionAllowedPaths: hooks.subagent?.sessionAllowedPaths,
        openBundledMcpServer: hooks.openBundledMcpServer,
      }),
    },
    { name: 'cortex-described-bash', factory: (pi) => installDescribedBash(pi, bashOutputDir(request.env)) },
  ];
  if (!request.disableHooks) {
    extensions.push({ name: 'cortex-hook-bridge', factory: (pi) => installHookBridge(pi, request.env) });
  }
  if (reportQuota) {
    extensions.push({ name: 'cortex-quota-probe', factory: createQuotaProbe(reportQuota) });
  }
  if (hooks.quotaStop) {
    extensions.push({ name: 'cortex-quota-stop', factory: createQuotaStop(hooks.quotaStop, hooks.onQuotaStop) });
  }
  return extensions;
}
