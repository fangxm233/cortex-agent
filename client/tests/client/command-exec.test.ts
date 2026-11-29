import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execBash, killCommandTree, type KillCommandTreeDeps } from '../../src/command-exec.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('execBash timeout', () => {
  it('returns at the deadline and kills descendants that hold output pipes', { skip: process.platform === 'win32' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-command-timeout-'));
    const marker = join(dir, 'descendant-survived');
    const startedAt = Date.now();

    try {
      const result = await execBash(`(sleep 2; touch ${JSON.stringify(marker)}) & wait`, 150);
      const elapsedMs = Date.now() - startedAt;

      assert.equal(result.exitCode, 124);
      assert.ok(elapsedMs < 1_000, `timeout returned after ${elapsedMs}ms`);
      await delay(2_100);
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('execBash shell exit', () => {
  it('returns once the shell exits even while a background job holds its output pipe', { skip: process.platform === 'win32' }, async () => {
    const startedAt = Date.now();
    const result = await execBash('sleep 30 & echo $!', 10_000);
    const elapsedMs = Date.now() - startedAt;
    const pid = Number(result.stdout.trim());

    try {
      assert.equal(result.exitCode, 0);
      assert.ok(elapsedMs < 3_000, `returned after ${elapsedMs}ms`);
      assert.ok(Number.isInteger(pid) && pid > 0, `background pid: ${result.stdout}`);
      assert.doesNotThrow(() => process.kill(pid, 0), 'the background job should survive the call');
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });

  it('keeps output written just before the shell exits', { skip: process.platform === 'win32' }, async () => {
    const result = await execBash('printf "%s" "$(seq 1 20000)"; echo tail-marker >&2; exit 3', 10_000);

    assert.equal(result.exitCode, 3);
    assert.ok(result.stdout.endsWith('20000'));
    assert.match(result.stderr, /tail-marker/);
  });
});

describe('killCommandTree', () => {
  it('kills a POSIX process group with SIGKILL', () => {
    const calls: unknown[][] = [];
    const deps: KillCommandTreeDeps = {
      kill: (...args: unknown[]) => { calls.push(args); return true; },
      execFileSync: () => Buffer.alloc(0),
    };

    killCommandTree(321, 'linux', deps);

    assert.deepEqual(calls, [[-321, 'SIGKILL']]);
  });

  it('uses taskkill tree mode on Windows', () => {
    const calls: unknown[][] = [];
    const deps: KillCommandTreeDeps = {
      kill: () => true,
      execFileSync: (...args: unknown[]) => { calls.push(args); return Buffer.alloc(0); },
    };

    killCommandTree(654, 'win32', deps);

    assert.deepEqual(calls, [['taskkill', ['/PID', '654', '/T', '/F'], { stdio: 'ignore', windowsHide: true }]]);
  });
});

describe('execBash exit near the deadline', () => {
  it('treats a shell that exited before the deadline as done, and spares its background job', { skip: process.platform === 'win32' }, async () => {
    const result = await execBash('sleep 30 & echo $!', 450);
    const pid = Number(result.stdout.trim());

    try {
      assert.equal(result.exitCode, 0);
      assert.doesNotThrow(() => process.kill(pid, 0), 'the background job should survive the call');
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });
});
