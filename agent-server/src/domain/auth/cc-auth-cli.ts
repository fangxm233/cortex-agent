import {
  spawn as nodeSpawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { CLAUDE_CONFIG_HOME } from '@core/paths.js';
import { scrubSecrets } from './login-flow.js';

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const OUTPUT_DETAIL_LIMIT = 200;
const AUTH_PROMPT = 'Paste code here if prompted >';
const AUTH_URL_PATTERN = /https:\/\/(?:claude\.com\/cai|claude\.ai)\/oauth\/authorize\?[^\s\x1b]+/;
const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const OSC_PATTERN = /\x1B\][^\x07]*(?:\x07|\x1B\\)/g;
const AUTH_ENV_ALLOWLIST = [
  'HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
] as const;

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
  apiProvider: string | null;
}

export class ClaudeAuthCliError extends Error {
  readonly name = 'ClaudeAuthCliError';

  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type ClaudeAuthSpawn = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio & { stdio: ['pipe', 'pipe', 'pipe'] },
) => ChildProcessWithoutNullStreams;

export interface ClaudeAuthCliDependencies {
  /** The config dir the command acts on: an account's own, else Cortex's. */
  configDir?: string;
  executable?: string;
  spawn?: ClaudeAuthSpawn;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeAuthLoginOptions {
  signal?: AbortSignal;
  onAuthorization(url: string): Promise<string>;
  onCodeSubmitted?: () => void;
}

/** Everything a command printed, and the values written to it that must never be echoed back. */
interface CapturedOutput {
  text: string;
  secrets: string[];
}

interface CommandOptions {
  signal?: AbortSignal;
  failureCode: string;
  output: CapturedOutput;
  onStop?: (error: Error) => void;
}

function cliError(code: string, message: string): ClaudeAuthCliError {
  return new ClaudeAuthCliError(code, message);
}

function withDetail(message: string, detail: string): string {
  return detail ? `${message.replace(/\.$/, '')}: ${detail}` : message;
}

/** Login, status and logout act on Cortex's own Claude config dir or an account's, never an
 *  inherited one. */
export function buildClaudeAuthEnv(
  source: NodeJS.ProcessEnv = process.env,
  configDir: string = CLAUDE_CONFIG_HOME,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { BROWSER: 'true', CLAUDE_CONFIG_DIR: configDir };
  for (const key of AUTH_ENV_ALLOWLIST) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

function spawnAuth(
  args: string[],
  dependencies: ClaudeAuthCliDependencies,
): ChildProcessWithoutNullStreams {
  const spawn = dependencies.spawn ?? nodeSpawn;
  return spawn(dependencies.executable ?? 'claude', args, {
    env: buildClaudeAuthEnv(dependencies.env, dependencies.configDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function commandError(code: string, detail = ''): ClaudeAuthCliError {
  const messages: Record<string, string> = {
    claude_auth_login_failed: 'Claude authentication login failed.',
    claude_auth_logout_failed: 'Claude authentication logout failed.',
    claude_auth_renew_failed: 'Claude authentication renewal failed.',
    claude_auth_status_failed: 'Claude authentication status check failed.',
  };
  return cliError(code, withDetail(messages[code] ?? 'Claude authentication command failed.', detail));
}

class ExitWaiter {
  private settled = false;
  private readonly timer: NodeJS.Timeout;
  private readonly onAbort = () => this.stop(cliError(
    'claude_auth_cancelled', 'Claude authentication was cancelled.',
  ));

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    dependencies: ClaudeAuthCliDependencies,
    private readonly options: CommandOptions,
    private readonly resolve: () => void,
    private readonly reject: (error: Error) => void,
  ) {
    this.timer = setTimeout(
      () => this.stop(cliError('claude_auth_timeout', 'Claude authentication timed out.')),
      dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
    child.once('error', error => this.finish(commandError(options.failureCode, error.message)));
    child.once('close', code => this.finish(
      code === 0 ? undefined : commandError(options.failureCode, lastOutputLine(options.output)),
    ));
    if (options.signal?.aborted) this.onAbort();
  }

  private cleanup(): void {
    clearTimeout(this.timer);
    this.options.signal?.removeEventListener('abort', this.onAbort);
  }

  private finish(error?: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    error ? this.reject(error) : this.resolve();
  }

  private stop(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    this.options.onStop?.(error);
    try { this.child.kill('SIGTERM'); } catch {}
    this.reject(error);
  }
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  dependencies: ClaudeAuthCliDependencies,
  options: CommandOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    new ExitWaiter(child, dependencies, options, resolve, reject);
  });
}

function appendBounded(current: string, chunk: unknown): string {
  const next = current + String(chunk);
  return next.length <= MAX_OUTPUT_CHARS ? next : next.slice(-MAX_OUTPUT_CHARS);
}

function stripTerminal(value: string): string {
  return value.replace(OSC_PATTERN, '').replace(ANSI_PATTERN, '');
}

function normalizeCode(value: string): string | null {
  const code = value.trim();
  return code && !/[\r\n]/.test(code) ? code : null;
}

function captureOutput(child: ChildProcessWithoutNullStreams): CapturedOutput {
  const captured: CapturedOutput = { text: '', secrets: [] };
  const append = (chunk: unknown) => { captured.text = appendBounded(captured.text, chunk); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return captured;
}

/** The command's last word on a failure: its final output line other than the login prompt and
 *  authorization URL, without terminal codes or anything written to it. */
function lastOutputLine(output: CapturedOutput): string {
  const lines = stripTerminal(output.text).split(AUTH_PROMPT).join('\n')
    .split(/\r\n|\r|\n/).map(line => line.trim())
    .filter(line => line && !AUTH_URL_PATTERN.test(line));
  const line = scrubSecrets(lines.at(-1) ?? '', output.secrets);
  return line.length > OUTPUT_DETAIL_LIMIT ? `${line.slice(0, OUTPUT_DETAIL_LIMIT - 1)}…` : line;
}

async function runStatusCommand(
  dependencies: ClaudeAuthCliDependencies,
  signal?: AbortSignal,
): Promise<string> {
  const child = spawnAuth(['auth', 'status', '--json'], dependencies);
  let stdout = '';
  child.stdout.on('data', chunk => { stdout = appendBounded(stdout, chunk); });
  const output = captureOutput(child);
  await waitForExit(child, dependencies, { signal, failureCode: 'claude_auth_status_failed', output });
  return stdout;
}

function parseStatus(output: string): ClaudeAuthStatus {
  try {
    const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
    if (typeof parsed.loggedIn !== 'boolean') throw new Error('missing loggedIn');
    return {
      loggedIn: parsed.loggedIn,
      authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod : null,
      apiProvider: typeof parsed.apiProvider === 'string' ? parsed.apiProvider : null,
    };
  } catch {
    throw cliError('claude_auth_status_invalid', 'Claude authentication status was invalid.');
  }
}

export async function readClaudeAuthStatus(
  dependencies: ClaudeAuthCliDependencies = {},
  signal?: AbortSignal,
): Promise<ClaudeAuthStatus> {
  return parseStatus(await runStatusCommand(dependencies, signal));
}

// A session that is told nothing: before it starts, Claude Code renews an expired access token and
// stores the new one, and with no message to answer it sends no model request. `auth status` renews
// too, but can exit before the renewal is done. Other setting files stay out, so nothing of the
// user's runs, and the retention keeps this start from clearing old transcripts.
const RENEW_ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--setting-sources', '',
  '--settings', JSON.stringify({ cleanupPeriodDays: 36_500, disableAllHooks: true }),
];

/** Have Claude Code renew its login's access token if it has expired. Whether that worked is what
 *  its store then says. */
export async function renewClaudeAuth(dependencies: ClaudeAuthCliDependencies = {}): Promise<void> {
  const child = spawnAuth(RENEW_ARGS, dependencies);
  const output = captureOutput(child);
  const exit = waitForExit(child, dependencies, { failureCode: 'claude_auth_renew_failed', output });
  child.stdin.end();
  await exit;
}

interface AuthorizationContext {
  child: ChildProcessWithoutNullStreams;
  options: ClaudeAuthLoginOptions;
  output: CapturedOutput;
  buffer: string;
  started: boolean;
  settled: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}

function failAuthorization(
  context: AuthorizationContext,
  error: Error,
  kill: boolean,
): void {
  if (context.settled) return;
  context.settled = true;
  if (kill) {
    try { context.child.kill('SIGTERM'); } catch {}
  }
  context.reject(error);
}

function writeAuthorization(context: AuthorizationContext, code: string): void {
  context.settled = true;
  context.output.secrets.push(code);
  try {
    context.child.stdin.write(`${code}\n`);
    context.options.onCodeSubmitted?.();
    context.resolve();
  } catch {
    try { context.child.kill('SIGTERM'); } catch {}
    context.reject(commandError('claude_auth_login_failed'));
  }
}

async function submitAuthorization(context: AuthorizationContext, url: string): Promise<void> {
  try {
    const code = normalizeCode(await context.options.onAuthorization(url));
    if (!code) throw commandError('claude_auth_login_failed');
    if (context.settled || context.options.signal?.aborted) return;
    writeAuthorization(context, code);
  } catch {
    failAuthorization(context, commandError('claude_auth_login_failed'), true);
  }
}

function inspectAuthorization(context: AuthorizationContext, chunk: unknown): void {
  context.buffer = appendBounded(context.buffer, chunk);
  const text = stripTerminal(context.buffer);
  const url = text.match(AUTH_URL_PATTERN)?.[0];
  if (context.started || !url || !text.includes(AUTH_PROMPT)) return;
  context.started = true;
  void submitAuthorization(context, url);
}

function authorizationPromise(
  child: ChildProcessWithoutNullStreams,
  options: ClaudeAuthLoginOptions,
  output: CapturedOutput,
  terminationError: () => Error | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const context: AuthorizationContext = {
      child, options, output, buffer: '', started: false, settled: false, resolve, reject,
    };
    const inspect = (chunk: unknown) => inspectAuthorization(context, chunk);
    child.stdout.on('data', inspect);
    child.stderr.on('data', inspect);
    child.once('close', () => failAuthorization(
      context,
      terminationError() ?? cliError(
        'claude_auth_login_protocol',
        withDetail('Claude authentication did not complete browser authorization.', lastOutputLine(output)),
      ),
      false,
    ));
  });
}

export async function loginClaudeAuth(
  options: ClaudeAuthLoginOptions,
  dependencies: ClaudeAuthCliDependencies = {},
): Promise<ClaudeAuthStatus> {
  const child = spawnAuth(['auth', 'login', '--claudeai'], dependencies);
  const output = captureOutput(child);
  let stoppedWith: Error | null = null;
  const authorization = authorizationPromise(child, options, output, () => stoppedWith);
  await Promise.all([
    authorization,
    waitForExit(child, dependencies, {
      signal: options.signal,
      failureCode: 'claude_auth_login_failed',
      output,
      onStop: error => { stoppedWith = error; },
    }),
  ]);
  const status = await readClaudeAuthStatus(dependencies, options.signal);
  if (!status.loggedIn) {
    throw cliError('claude_auth_not_logged_in', 'Claude Code did not persist the login.');
  }
  return status;
}

export async function logoutClaudeAuth(
  dependencies: ClaudeAuthCliDependencies = {},
): Promise<void> {
  const child = spawnAuth(['auth', 'logout'], dependencies);
  const output = captureOutput(child);
  await waitForExit(child, dependencies, { failureCode: 'claude_auth_logout_failed', output });
  const status = await readClaudeAuthStatus(dependencies);
  if (status.loggedIn) {
    throw cliError('claude_auth_still_logged_in', 'Claude Code remained logged in after logout.');
  }
}
