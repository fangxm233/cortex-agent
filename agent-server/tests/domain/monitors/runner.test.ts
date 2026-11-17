import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  READ_CAP_BYTES, cleanupScript, launchScript, monitorDir, parsePid, parseRead, readScript, runLocalBash,
} from '../../../src/domain/monitors/runner.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function tempDir(): { dir: string; word: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'mon-test-'));
  roots.push(root);
  const dir = path.join(root, 'mon_1');
  return { dir, word: `'${dir}'` };
}

async function readUntil(word: string, offset: number, done: (r: ReturnType<typeof parseRead>) => boolean) {
  for (let i = 0; i < 50; i++) {
    const r = parseRead(await runLocalBash(readScript(word, offset), 5000));
    if (done(r)) return r;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out');
}

describe('monitorDir', () => {
  test('device dirs live under $HOME, ids are validated', () => {
    expect(monitorDir('mon_ab12', 'lab')).toBe('"$HOME/.cortex/tmp/monitors/mon_ab12"');
    expect(() => monitorDir('mon_x;rm', null)).toThrow();
  });
});

describe('parseRead', () => {
  test('decodes output, exit code, liveness and stderr', () => {
    const out = Buffer.from('a\nb\n').toString('base64');
    const err = Buffer.from('oops\n').toString('base64');
    const r = parseRead(`exit=3\nalive=0\nerr=${err}\nout=${out}\n`);
    expect(r).toEqual({ chunk: Buffer.from('a\nb\n'), full: false, exitCode: 3, alive: false, stderrTail: 'oops' });
  });

  test('a running command has no exit code; a capped chunk is full', () => {
    const big = Buffer.alloc(READ_CAP_BYTES, 0x61).toString('base64');
    const r = parseRead(`exit=\nalive=1\nerr=\nout=${big}`);
    expect(r.exitCode).toBeNull();
    expect(r.full).toBe(true);
  });

  test('garbage is an error, not an empty read', () => {
    expect(() => parseRead('bash: command not found')).toThrow();
  });
});

describe('local launch / read / cleanup', () => {
  test('a command runs detached in its cwd, its output and exit code are read, cleanup removes the dir', async () => {
    const { dir, word } = tempDir();
    const cwd = path.dirname(dir);
    const command = `echo "in $(pwd)"; echo second; echo bad >&2; exit 3`;
    const pid = parsePid(await runLocalBash(launchScript(word, command, cwd), 10_000));
    expect(pid).toBeGreaterThan(1);
    const r = await readUntil(word, 0, (x) => x.exitCode !== null);
    expect(r.chunk.toString()).toBe(`in ${cwd}\nsecond\n`);
    expect(r.exitCode).toBe(3);
    expect(r.stderrTail).toBe('bad');
    const tail = parseRead(await runLocalBash(readScript(word, 'in '.length), 5000));
    expect(tail.chunk.toString().startsWith(cwd)).toBe(true);
    await runLocalBash(cleanupScript(word), 5000);
    expect(existsSync(dir)).toBe(false);
  });

  test('cleanup kills the whole process group of a running command', async () => {
    const { dir, word } = tempDir();
    const pid = parsePid(await runLocalBash(launchScript(word, 'while true; do echo tick; sleep 0.2; done | cat', null), 10_000));
    const live = await readUntil(word, 0, (x) => x.chunk.length > 0);
    expect(live.alive).toBe(true);
    await runLocalBash(cleanupScript(word), 5000);
    expect(existsSync(dir)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const group = await runLocalBash(`kill -0 -- -${pid} 2>/dev/null && echo alive || echo gone`, 5000);
    expect(group.trim()).toBe('gone');
  });
});
