import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { win32 } from 'node:path';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface KillCommandTreeDeps {
  kill: (pid: number, signal: NodeJS.Signals) => boolean;
  execFileSync: (file: string, args: string[], options: { stdio: 'ignore'; windowsHide: boolean }) => unknown;
}

const GIT_BASH_PATHS = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
];

const DEFAULT_KILL_DEPS: KillCommandTreeDeps = {
  kill: (pid, signal) => process.kill(pid, signal),
  execFileSync: (file, args, options) => execFileSync(file, args, options),
};

class OutputAccumulator {
  private head = '';
  private headFull = false;
  private tail = '';
  private totalChars = 0;
  private readonly headSize: number;
  private readonly tailSize: number;

  constructor(maxBytes: number) {
    this.headSize = Math.floor(maxBytes * 0.6);
    this.tailSize = Math.floor(maxBytes * 0.4);
  }

  append(data: string): void {
    this.totalChars += data.length;
    if (!this.headFull) {
      this.appendHead(data);
      return;
    }
    this.tail += data;
    if (this.tail.length > this.tailSize * 2) this.tail = this.tail.slice(-this.tailSize);
  }

  toString(): string {
    if (!this.headFull) return this.head;
    const finalTail = this.tail.slice(-this.tailSize);
    const omitted = this.totalChars - this.head.length - finalTail.length;
    return `${this.head}\n\n[... ${omitted} chars truncated ...]\n\n${finalTail}`;
  }

  private appendHead(data: string): void {
    this.head += data;
    if (this.head.length <= this.headSize) return;
    this.tail = this.head.slice(this.headSize);
    this.head = this.head.slice(0, this.headSize);
    this.headFull = true;
  }
}

export function killCommandTree(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  deps: KillCommandTreeDeps = DEFAULT_KILL_DEPS,
): void {
  try {
    if (platform === 'win32') {
      deps.execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    }
    deps.kill(-pid, 'SIGKILL');
  } catch {
    // The command may have exited between the timer and the kill attempt.
  }
}

export function spawnCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  maxOutputBytes = 500_000,
): Promise<CommandResult> {
  const proc = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
    detached: process.platform !== 'win32',
    // The client runs without a console on Windows, so a console program (bash, grep, rg)
    // would otherwise get a new, visible console window for as long as it runs.
    windowsHide: true,
  });
  const stdout = new OutputAccumulator(maxOutputBytes);
  const stderr = new OutputAccumulator(50_000);
  proc.stdout.on('data', (data: Buffer) => stdout.append(data.toString()));
  proc.stderr.on('data', (data: Buffer) => stderr.append(data.toString()));
  return monitorCommand(proc, stdout, stderr, timeoutMs);
}

export function execBash(
  command: string,
  timeoutMs: number,
): Promise<CommandResult> {
  const shell = resolveBash();
  if (!shell) {
    return Promise.resolve({ stdout: '', stderr: 'bash not found (git-bash not installed on Windows?)', exitCode: 127 });
  }
  return spawnCommand(shell, ['-l', '-c', command], timeoutMs, 200_000);
}

export function execBashBackground(command: string): { pid: number | undefined } {
  const shell = resolveBash();
  if (!shell) return { pid: undefined };
  const proc = spawn(shell, ['-l', '-c', command], {
    stdio: 'ignore',
    detached: true,
    env: { ...process.env },
    windowsHide: true,
  });
  proc.unref();
  return { pid: proc.pid };
}

/**
 * After the command's process exits, how long its pipes get to drain. A background job it started
 * inherits them and can hold them open for as long as it runs; the call returns without waiting for
 * it, so the job neither stalls the call until its timeout nor gets killed by that timeout. The
 * pipes stay read after that, so the job never blocks on a full one or dies of SIGPIPE.
 */
const EXIT_DRAIN_MS = 500;

function monitorCommand(
  proc: ReturnType<typeof spawn>,
  stdout: OutputAccumulator,
  stderr: OutputAccumulator,
  timeoutMs: number,
): Promise<CommandResult> {
  const snapshot = (exitCode: number, note?: string): CommandResult => ({
    stdout: stdout.toString(),
    stderr: note ? joinStderr(stderr.toString(), note) : stderr.toString(),
    exitCode,
  });
  return new Promise((resolve) => {
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      // The shell already exited and only a background job holds the pipes: not a timeout.
      if (proc.exitCode !== null || proc.signalCode !== null) return finish(snapshot(proc.exitCode ?? 1));
      if (proc.pid) killCommandTree(proc.pid);
      finish(snapshot(124, `Command timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    proc.on('exit', (code) => {
      if (!settled) drainTimer = setTimeout(() => finish(snapshot(code ?? 1)), EXIT_DRAIN_MS);
    });
    proc.on('close', (code) => finish(snapshot(code ?? 1)));
    proc.on('error', (error) => finish(snapshot(127, error.message)));
  });
}

/** Native supplies an already verified selection; never silently replace a stale selection. */
export function resolveBash(posixShell = '/bin/bash'): string | null {
  if (process.platform !== 'win32') return posixShell;
  const selected = process.env.CORTEX_GIT_BASH_PATH;
  if (selected !== undefined) {
    if (!selected || !fs.existsSync(selected)) {
      throw new Error(`CORTEX_GIT_BASH_PATH points to a missing Git Bash executable: "${selected}"`);
    }
    return selected;
  }
  return GIT_BASH_PATHS.find((candidate) => fs.existsSync(candidate)) ?? findBashOnPath();
}

function findBashOnPath(): string | null {
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH');
  const directories = (process.env[pathKey ?? 'PATH'] ?? '').split(';').filter(Boolean);
  const candidates = directories.map((directory) => win32.join(directory.replace(/^"|"$/g, ''), 'bash.exe'));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function joinStderr(stderr: string, message: string): string {
  if (!stderr) return message;
  return `${stderr}${stderr.endsWith('\n') ? '' : '\n'}${message}`;
}
