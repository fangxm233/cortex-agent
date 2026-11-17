// Running a monitor's command, detached, on this machine or a connected device.
//
// Everything is a short bash script, so one code path serves both places: locally it runs through
// `bash -c`, on a device through the same `bash` action `remote_bash` uses. The command runs in a
// process group of its own (`set -m`) under `nohup`, writing stdout/stderr/exit code to files in
// its own directory. It therefore outlives a server restart, and a restarted server resumes reading
// `out` from the offset it persisted. Stopping kills the whole group; ending removes the directory.

import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { STORE_DIR } from '@core/paths.js';
import type { MonitorRead } from './policy.js';

/** Bytes of stdout one read returns at most. */
export const READ_CAP_BYTES = 64 * 1024;
const STDERR_TAIL_LINES = 5;

/** Runs a bash script locally (`device` null) or on a connected device; resolves its stdout. */
export type MonitorShell = (device: string | null, script: string, timeoutMs: number) => Promise<string>;

/** Where a monitor's files live, as a shell word. Ids are `mon_<hex>`, so nothing needs escaping. */
export function monitorDir(id: string, device: string | null): string {
  if (!/^mon_[0-9a-f]+$/.test(id)) throw new Error(`bad monitor id: ${id}`);
  return device ? `"$HOME/.cortex/tmp/monitors/${id}"` : `'${path.join(STORE_DIR, 'monitors', id)}'`;
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

const RUN_SH = [
  'D="$(cd "$(dirname "$0")" && pwd)"',
  'cd "$(cat "$D/cwd" 2>/dev/null)" 2>/dev/null || cd ~',
  'echo $$ > "$D/pid"',
  'bash "$D/cmd.sh" > "$D/out" 2> "$D/err" < /dev/null',
  'echo $? > "$D/exit"',
].join('\n');

/** Writes the command and its wrapper, starts it detached, and prints its process-group id. */
export function launchScript(dir: string, command: string, cwd: string | null): string {
  return [
    `D=${dir}`,
    'mkdir -p "$D" || exit 1',
    `printf %s '${b64(command)}' | base64 -d > "$D/cmd.sh"`,
    `printf %s '${b64(cwd ?? '')}' | base64 -d > "$D/cwd"`,
    `printf %s '${b64(RUN_SH)}' | base64 -d > "$D/run.sh"`,
    'set -m',
    'nohup bash "$D/run.sh" > /dev/null 2>&1 < /dev/null &',
    'for i in $(seq 1 50); do [ -s "$D/pid" ] && break; sleep 0.1; done',
    'cat "$D/pid"',
  ].join('\n');
}

/** Prints `key=value` lines: exit code, liveness, stderr tail and the new stdout bytes (base64). */
export function readScript(dir: string, offset: number): string {
  return [
    `D=${dir}`,
    'P=$(cat "$D/pid" 2>/dev/null)',
    'echo "exit=$(cat "$D/exit" 2>/dev/null)"',
    'if [ -n "$P" ] && kill -0 -- "-$P" 2>/dev/null; then echo alive=1; else echo alive=0; fi',
    `echo "err=$(tail -n ${STDERR_TAIL_LINES} "$D/err" 2>/dev/null | base64 | tr -d '\\n')"`,
    `echo "out=$(tail -c +${offset + 1} "$D/out" 2>/dev/null | head -c ${READ_CAP_BYTES} | base64 | tr -d '\\n')"`,
  ].join('\n');
}

/** Kills the command's process group, then removes its directory. Safe to run twice. */
export function cleanupScript(dir: string): string {
  return [
    `D=${dir}`,
    'P=$(cat "$D/pid" 2>/dev/null)',
    'if [ -n "$P" ] && kill -- "-$P" 2>/dev/null; then sleep 0.3; kill -KILL -- "-$P" 2>/dev/null; fi',
    'rm -f "$D/cmd.sh" "$D/run.sh" "$D/cwd" "$D/pid" "$D/out" "$D/err" "$D/exit"',
    'rmdir "$D" 2>/dev/null',
    'true',
  ].join('\n');
}

function field(stdout: string, key: string): string {
  const line = stdout.split('\n').find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() : '';
}

export function parseRead(stdout: string): MonitorRead {
  if (!/^alive=[01]$/m.test(stdout)) throw new Error('monitor read returned no status');
  const chunk = Buffer.from(field(stdout, 'out'), 'base64');
  const exit = field(stdout, 'exit');
  return {
    chunk,
    full: chunk.length >= READ_CAP_BYTES,
    exitCode: /^-?\d+$/.test(exit) ? Number(exit) : null,
    alive: field(stdout, 'alive') === '1',
    stderrTail: Buffer.from(field(stdout, 'err'), 'base64').toString('utf8').trimEnd(),
  };
}

export function parsePid(stdout: string): number {
  const pid = Number(stdout.trim().split('\n').at(-1));
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('the command did not start');
  return pid;
}

/** The local half of MonitorShell. */
export function runLocalBash(script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('bash', ['-c', script], { timeout: timeoutMs, maxBuffer: 4 * READ_CAP_BYTES },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });
}
