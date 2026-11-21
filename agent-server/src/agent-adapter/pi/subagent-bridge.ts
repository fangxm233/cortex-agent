import type { StartBackgroundSubagent, StopBackgroundSubagent } from './background-subagent.js';
import type { RunForeignSubagent } from './subagent.js';
import type { CheckDelegatedModel } from '@core/agents/subagent/delegation-policy.js';
import type { AllowedPath } from '@core/allowed-paths.js';

/**
 * What the `agent` tool cannot do on its own.
 *
 * A PI session runs nested `pi` children itself — that is in-process and needs nothing from the
 * host. The other two shapes do: a child on another backend goes through the daemon's runner, and
 * a backgrounded call goes into the daemon's run registry and comes back through its delivery
 * route. Both are domain/orchestration state, so the adapter declares the port and the host fills
 * it (`domain/runs/adapters.ts`). Every member is optional in the sense that an unfilled bridge
 * degrades the tool honestly rather than reaching for a module default (D10).
 */
export interface PiSubagentBridge {
  /** The host's delegation policy over models a task names; absent, any model may be named. */
  checkDelegatedModel?: CheckDelegatedModel;
  runForeignSubagent?: RunForeignSubagent;
  startBackgroundSubagent?: StartBackgroundSubagent;
  stopBackgroundSubagent?: StopBackgroundSubagent;
  /** A session's current authorized paths, for the children of a clean session. */
  sessionAllowedPaths?: (sessionId: string) => Promise<AllowedPath[]>;
}
