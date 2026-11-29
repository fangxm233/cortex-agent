import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';
import { loadAistatusDir } from './aistatus-dir.js';

// This file lives at dist/core/paths.js when installed (or running from repo via tsx).
// Two levels up resolves to the install/package root, which contains `dist/` and `defaults/`.
//   Install layout:  <prefix>/lib/node_modules/cortex-agent-server/{dist,defaults}/
//   Repo layout:     <repo>/agent-server/{dist,defaults}/  (Node resolves symlinks via realpath)
const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Installed package root — where `dist/` and `defaults/` live. Immutable code/assets,
 *  never write here. For user-mutable state use DATA_DIR. */
export const INSTALL_ROOT = path.resolve(CORE_DIR, '..', '..');

/** Assets shipped with the package. Read-only at runtime: built-in plugins, hooks, rules, agent
 *  roles and prompts are read in place (user files in DATA_DIR override them, see
 *  core/builtin-layer.ts); `cortex init` copies only the user scaffolds from here into DATA_DIR. */
export const DEFAULTS_DIR = path.join(INSTALL_ROOT, 'defaults');

/** @deprecated Use INSTALL_ROOT. Kept as alias during refactor. */
export const PACKAGE_ROOT = INSTALL_ROOT;

/** @deprecated Use INSTALL_ROOT. Kept as alias during refactor. */
export const SERVER_ROOT = INSTALL_ROOT;

/** @deprecated Use INSTALL_ROOT or DATA_DIR depending on intent. Alias during refactor. */
export const REPO_ROOT = INSTALL_ROOT;

/** User data directory. Reads $CORTEX_HOME, falls back to ~/.cortex/. */
export const DATA_DIR = process.env.CORTEX_HOME
  ? path.resolve(process.env.CORTEX_HOME)
  : path.join(os.homedir(), '.cortex');

/** Default working directory for model-controlled backend processes. Reads $CORTEX_AGENT_CWD,
 *  falls back to DATA_DIR (ordinary Cortex sessions work inside the Cortex home).
 *
 *  A benchmark trial is the case that needs the override: the whole server exists to run one
 *  task whose workspace is elsewhere (`/app`), and the launcher states that directory here.
 *  Fail-closed on a bad value — a silently wrong agent cwd is exactly the defect this replaced:
 *  the attempt journal recorded one directory while the backend actually ran in another. */
function resolveAgentCwdEnv(): string {
  const declared = process.env.CORTEX_AGENT_CWD;
  if (!declared) return DATA_DIR;
  const resolved = path.resolve(declared);
  if (!path.isAbsolute(declared) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(
      `CORTEX_AGENT_CWD must be an absolute path to an existing directory: ${declared}`);
  }
  return resolved;
}

export const AGENT_CWD = resolveAgentCwdEnv();

/** The single resolution of "where does this backend process run". Every spawn site and the
 *  production attempt journal call this one function, so the recorded cwd cannot drift from the
 *  spawned cwd — they are the same expression, not two fallbacks that happen to agree. */
export function resolveSpawnCwd(cwd?: string): string {
  return path.resolve(cwd ?? AGENT_CWD);
}

/** Where a session's backend runs, and so where Claude keeps its transcript: a clean session's own
 *  workspace, every other session the default cwd. Transcript, backup and keep-warm lookups go
 *  through this so they find the file the spawn wrote. */
export function sessionSpawnCwd(session?: { workspaceDir?: string | null } | null): string {
  return resolveSpawnCwd(session?.workspaceDir ?? undefined);
}

/** aistatus state (the usage-sharing config.yaml, an earlier gateway.yaml) — see core/aistatus-dir.ts. */
export const AISTATUS_DIR = loadAistatusDir(path.join(DATA_DIR, 'config'));

/** Configuration files — .env, budget, models, environments, etc. (DATA_DIR/config/). */
export const CONFIG_DIR = path.join(DATA_DIR, 'config');

/** Persistent store for runtime JSON state files (DATA_DIR/data/). */
export const STORE_DIR = path.join(DATA_DIR, 'data');

/** Accounts past their five-hour stop threshold, read by the quota-stop hook on every Claude tool
 *  call. Present only while some account is stopped. */
export const QUOTA_STOP_FILE = path.join(STORE_DIR, 'quota-stop.json');

/** Cortex's own Claude Code config dir (DATA_DIR/data/claude). Every `claude` process Cortex
 *  starts gets it as CLAUDE_CONFIG_DIR, so Cortex's transcripts, settings, plugins and login stay
 *  apart from the user's terminal `~/.claude`. */
export const CLAUDE_CONFIG_HOME = path.join(STORE_DIR, 'claude');

/** One Claude Code config dir per additional Claude account (DATA_DIR/data/claude-accounts/<id>).
 *  Only the login is the account's own; the rest links back to CLAUDE_CONFIG_HOME. */
export const CLAUDE_ACCOUNTS_HOME = path.join(STORE_DIR, 'claude-accounts');

/** One PI agent dir per additional PI account (DATA_DIR/data/pi-accounts/<id>): its own auth.json,
 *  with the same provider catalog Cortex writes into its own agent dir. */
export const PI_ACCOUNTS_HOME = path.join(STORE_DIR, 'pi-accounts');

/** The terminal's own Claude Code config dir. Cortex never runs Claude against it; only the
 *  one-time transcript migration and the first settings seed read from it. */
export const USER_CLAUDE_CONFIG_DIR = path.join(os.homedir(), '.claude');

/** The daemon supervisor's own pid (its singleton lock). */
export const DAEMON_PID_FILE = path.join(STORE_DIR, 'daemon.pid');
/** The pid of the app.js child the daemon is supervising. */
export const DAEMON_CHILD_PID_FILE = path.join(STORE_DIR, 'daemon-child.pid');
/** Touching this file makes the daemon drain and respawn app.js from the installed dist. */
export const RESTART_TRIGGER_FILE = path.join(STORE_DIR, '.restart');

/** Research context root — OVERVIEW, decisions, projects, scans, user profile (DATA_DIR/context/). */
export const CONTEXT_DIR = path.join(DATA_DIR, 'context');

/** User project directory. Reads $CORTEX_PROJECTS_DIR, falls back to CONTEXT_DIR/projects/. */
export const PROJECTS_DIR = process.env.CORTEX_PROJECTS_DIR
  ? path.resolve(process.env.CORTEX_PROJECTS_DIR)
  : path.join(CONTEXT_DIR, 'projects');

/** Temporary workspace directory for attachments, tool results, etc. */
export const WORKSPACE_DIR = path.join(DATA_DIR, 'tmp');

/** Clean-mode workspaces: one folder per clean session or subagent (DATA_DIR/workspaces/). */
export const CLEAN_WORKSPACES_DIR = path.join(DATA_DIR, 'workspaces');

/** Resolve a UI-relative `workspace/…` path to an absolute path strictly inside WORKSPACE_DIR.
 *  The `workspace/` prefix is a stable UI-facing ALIAS for WORKSPACE_DIR's contents — it is NOT the
 *  directory's real basename (which is `tmp`). File cards (attachments/outputs) are stored under
 *  `WORKSPACE_DIR/<sub>` and surfaced to the UI as `workspace/<sub>`; every consumer that turns such a
 *  relative path back into an absolute one MUST go through here so the alias resolves consistently
 *  (the divergent `path.join(WORKSPACE_DIR, '..', rel)` in agent-runner produced `<DATA_DIR>/workspace/…`,
 *  a non-existent path, once WORKSPACE_DIR moved from `workspace` to `tmp`).
 *  Returns null when the prefix is wrong or the resolved target escapes the workspace root. */
export function resolveWorkspaceRelPath(rel: string): string | null {
  const PREFIX = 'workspace/';
  if (!rel.startsWith(PREFIX)) return null;
  const sub = rel.slice(PREFIX.length);
  const root = path.resolve(WORKSPACE_DIR);
  const target = path.resolve(root, sub);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

/** Plugin packages directory (DATA_DIR/plugins/). */
export const PLUGINS_DIR = path.join(DATA_DIR, 'plugins');

/** Prompt files directory — directives, systemPrompts, promptTemplates (DATA_DIR/prompts/). */
export const PROMPTS_DIR = path.join(DATA_DIR, 'prompts');

/** Claude Code hook scripts directory (DATA_DIR/hooks/). */
export const HOOKS_DIR = path.join(DATA_DIR, 'hooks');

/** Log files directory — server daily logs, event logs, session logs (DATA_DIR/logs/). */
export const LOGS_DIR = path.join(DATA_DIR, 'logs');
