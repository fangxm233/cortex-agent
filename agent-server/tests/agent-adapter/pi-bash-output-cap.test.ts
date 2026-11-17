import { afterEach, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { WORKSPACE_DIR } from '@core/paths.js';
import {
  BASH_OUTPUT_CAP_CHARS, bashOutputDir, capBashResult, withOutputCap,
} from '../../src/agent-adapter/pi/bash-output-cap.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bash-cap-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const lines = (from: number, to: number, pad = ''): string =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}${pad}`).join('\n');

function textResult(text: string, extra: Record<string, unknown> = {}): any {
  return { content: [{ type: 'text', text }], details: undefined, ...extra };
}

const textOf = (result: any): string => result.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');

test('output at the threshold is returned unchanged and nothing is saved', async () => {
  const result = textResult('x'.repeat(BASH_OUTPUT_CAP_CHARS));
  assert.equal(await capBashResult(result, dir, 'call_1'), result);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('output above the threshold is saved whole and replaced by a head-and-tail preview', async () => {
  const text = lines(1, 4000);
  assert.ok(text.length > BASH_OUTPUT_CAP_CHARS);
  const structuredContent = { output: text, truncated: false, exit_code: 0, wall_time_seconds: 0.1 };
  const capped = await capBashResult(textResult(text, { structuredContent }), dir, 'call_1');
  const file = path.join(dir, 'call_1.txt');
  assert.equal(await fs.readFile(file, 'utf8'), text);
  const preview = textOf(capped);
  assert.match(preview.split('\n')[0], new RegExp(`^Output too large \\(\\d+\\.\\dKB, 4,000 lines\\)\\. Full output saved to: ${file}$`));
  assert.ok(preview.includes('line 1\nline 2\n'));
  assert.ok(preview.endsWith('line 3999\nline 4000'));
  assert.ok(!preview.includes('line 2000\n'));
  assert.ok(preview.length < 2600, `preview is ${preview.length} chars`);
  assert.equal(capped.structuredContent, structuredContent);
  assert.equal(capped.details, undefined);
});

test('an error result is capped the same way and keeps its exit status in the tail', async () => {
  const text = `${lines(1, 4000)}\n\nCommand exited with code 2`;
  const capped = await capBashResult(textResult(text, { isError: true }), dir, 'call_err');
  assert.equal(capped.isError, true);
  assert.ok(textOf(capped).endsWith('line 4000\n\nCommand exited with code 2'));
  assert.equal(await fs.readFile(path.join(dir, 'call_err.txt'), 'utf8'), text);
});

test('non-text content keeps its place beside the preview', async () => {
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
  const result = { content: [{ type: 'text', text: lines(1, 4000) }, image], details: undefined } as any;
  const capped = await capBashResult(result, dir, 'call_img');
  assert.equal(capped.content.length, 2);
  assert.equal(capped.content[0].type, 'text');
  assert.equal(capped.content[1], image);
});

test('output PI already truncated points at PI\'s complete file instead of saving the tail', async () => {
  const pad = ' abcdefghijklmnop';
  const full = lines(1, 9000, pad);
  const piFile = path.join(dir, 'pi-bash-abc.log');
  await fs.writeFile(piFile, full);
  const tail = lines(7001, 9000, pad);
  const text = `${tail}\n\n[Showing lines 7001-9000 of 9000. Full output: ${piFile}]\n\nCommand exited with code 1`;
  const truncation = { truncated: true, truncatedBy: 'lines', totalLines: 9000, totalBytes: Buffer.byteLength(full) };
  const details = { truncation, fullOutputPath: piFile };
  const capped = await capBashResult(textResult(text, { details, isError: true }), dir, 'call_pi');
  const preview = textOf(capped);
  assert.deepEqual(await fs.readdir(dir), ['pi-bash-abc.log']);
  assert.match(preview.split('\n')[0], new RegExp(`^Output too large \\(\\d+\\.\\dKB, 9,000 lines\\)\\. Full output saved to: ${piFile}$`));
  assert.ok(preview.includes(`line 1${pad}\nline 2${pad}\n`));
  assert.ok(preview.endsWith(`line 9000${pad}\n\nCommand exited with code 1`));
  assert.ok(!preview.includes('[Showing lines'));
  assert.equal(capped.details, details);
  assert.equal(capped.isError, true);
});

test('the output directory is the session\'s outputs area, or a temp directory without a usable session id', () => {
  assert.equal(bashOutputDir({ CORTEX_SESSION_ID: 'abc-123' }), path.join(WORKSPACE_DIR, 'outputs', 'abc-123', 'tool-results'));
  const fallback = path.join(os.tmpdir(), 'cortex-bash-output');
  assert.equal(bashOutputDir({}), fallback);
  assert.equal(bashOutputDir({ CORTEX_SESSION_ID: '../escape' }), fallback);
});

test('PI\'s bash wrapped with the cap saves a large output and leaves a small one alone', async () => {
  const bash = withOutputCap(createBashToolDefinition(process.cwd(), {}), dir);
  const small = await bash.execute('t_small', { command: 'echo hi' } as any, undefined, undefined, undefined as any);
  assert.equal(textOf(small).trim(), 'hi');
  const command = "seq -f 'row %g abcdefghijklmnopqrstuvwxyz' 1 1200";
  const large = await bash.execute('t_large', { command } as any, undefined, undefined, undefined as any);
  const saved = await fs.readFile(path.join(dir, 't_large.txt'), 'utf8');
  assert.equal(saved.trim().split('\n').length, 1200);
  assert.ok(textOf(large).startsWith('Output too large'));
  assert.ok(textOf(large).trimEnd().endsWith('row 1200 abcdefghijklmnopqrstuvwxyz'));
  assert.equal((large.structuredContent as any).output.trim().split('\n').length, 1200);
});

test('PI\'s bash wrapped with the cap points output PI truncated at PI\'s own full-output file', async () => {
  const bash = withOutputCap(createBashToolDefinition(process.cwd(), {}), dir);
  const command = "seq -f 'row %g abcdefghijklmnopqrstuvwxyz' 1 20000";
  const result = await bash.execute('t_pi', { command } as any, undefined, undefined, undefined as any);
  const piFile = (result.details as any).fullOutputPath as string;
  const preview = textOf(result);
  assert.ok(preview.startsWith(`Output too large (`) && preview.split('\n')[0].endsWith(`20,000 lines). Full output saved to: ${piFile}`));
  assert.ok(preview.includes('\nrow 1 abcdefghijklmnopqrstuvwxyz\nrow 2 abcdefghijklmnopqrstuvwxyz\n'));
  assert.ok(preview.trimEnd().endsWith('row 19999 abcdefghijklmnopqrstuvwxyz\nrow 20000 abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!preview.includes('[Showing lines'));
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal((await fs.readFile(piFile, 'utf8')).trim().split('\n').length, 20000);
  await fs.rm(piFile, { force: true });
});
