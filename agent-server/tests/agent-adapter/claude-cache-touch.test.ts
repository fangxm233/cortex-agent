import { afterEach, describe, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  lastCacheTouch, lastModelActivity, noteCacheRefresh, resetCacheTouches, reloadCacheTouches,
  cachePrefixIdentity, cacheSession, noteCacheSession, forgetCacheSession, lastCacheRefresh, lastCacheUsage,
} from '../../src/agent-adapter/claude/cache-touch.js';
import { flushCacheSessions } from '../../src/agent-adapter/claude/cache-identity-store.js';

import { engineSpecFixture } from '../engine-spec-fixture.js';

const dirs: string[] = [];

function transcript(lines: unknown[], mtime?: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-touch-'));
  dirs.push(dir);
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  if (mtime !== undefined) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

const T = Date.parse('2026-01-02T03:04:05.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

afterEach(() => {
  resetCacheTouches();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('lastModelActivity', () => {
  test('ignores the untimestamped entries a process appends on exit', () => {
    const file = transcript([
      { type: 'user', timestamp: iso(T - 60_000), message: { role: 'user', content: 'hi' } },
      { type: 'assistant', timestamp: iso(T), message: { model: 'claude-x', content: [] } },
      { type: 'last-prompt', lastPrompt: 'hi' },
      { type: 'cost-state', sessionId: 's', totalCostUSD: 1 },
    ], T + 65 * 60_000);
    assert.equal(lastModelActivity(file), T);
  });

  test('skips synthetic assistant records', () => {
    const file = transcript([
      { type: 'assistant', timestamp: iso(T), message: { model: 'claude-x', content: [] } },
      { type: 'assistant', timestamp: iso(T + 5_000), message: { model: '<synthetic>', content: [] } },
    ]);
    assert.equal(lastModelActivity(file), T);
  });

  test('falls back to mtime without a timestamped record, and tolerates junk lines', () => {
    const file = transcript(['{not json', { type: 'cost-state', totalCostUSD: 1 }], T);
    assert.equal(Math.round(lastModelActivity(file)!), T);
  });

  test('is null for a missing transcript', () => {
    assert.equal(lastModelActivity(path.join(os.tmpdir(), 'no-such-transcript.jsonl')), null);
  });
});

describe('lastCacheTouch', () => {
  test('takes the later of model activity and a keep-warm refresh', () => {
    const file = transcript([{ type: 'assistant', timestamp: iso(T), message: { model: 'claude-x' } }]);
    assert.equal(lastCacheTouch(file, 's'), T);
    noteCacheRefresh('s', T + 50 * 60_000);
    assert.equal(lastCacheTouch(file, 's'), T + 50 * 60_000);
    noteCacheRefresh('s', T - 1);
    assert.equal(lastCacheTouch(file, 's'), T);
  });

  test('falls back to the refresh when the transcript is missing', () => {
    noteCacheRefresh('s', T);
    assert.equal(lastCacheTouch(path.join(os.tmpdir(), 'no-such-transcript.jsonl'), 's'), T);
  });
});


const actualSelection = { backend: 'claude' as const, provider: null, connection: 'work', model: 'claude-x[1m]', thinking: null };
const cacheSpec = () => engineSpecFixture({
  model: 'claude-x[1m]', connection: 'work', systemPrompt: 'stable prompt',
  cortexContext: { selection: actualSelection, trackSessionId: 'track-1' },
});

test('cache session binds the actual route/model and survives no inferred defaults', () => {
  assert.equal(cacheSession('s'), null);
  const spec = cacheSpec();
  noteCacheSession('s', spec, 'claude-x');
  assert.deepEqual(cacheSession('s')?.selection, actualSelection);
  const returned = cacheSession('s')!;
  returned.selection.connection = 'other';
  assert.equal(cacheSession('s')?.selection.connection, 'work');
  forgetCacheSession('s', 'wrong-prefix');
  assert.ok(cacheSession('s'));
  forgetCacheSession('s', returned.prefix);
  assert.equal(cacheSession('s'), null);
});

test('cache identity ignores execution IDs but tracks model, prefix, tools and route', () => {
  const spec = cacheSpec();
  const identity = cachePrefixIdentity(spec);
  spec.env.context!.executionId = 'next-run';
  spec.resume.backendSessionId = 'new-backend';
  assert.equal(cachePrefixIdentity(spec), identity);
  for (const field of ['model', 'prompt', 'tools', 'route'] as const) {
    const changed = cacheSpec();
    if (field === 'model') changed.model.id = 'claude-other';
    if (field === 'prompt') changed.prompt.append = 'changed';
    if (field === 'tools') changed.tools.canonical = ['read'];
    if (field === 'route') changed.route.connection = 'other';
    assert.notEqual(cachePrefixIdentity(changed), identity);
  }
});

test('a fallback model invalidates the old cache identity rather than warming the wrong model', () => {
  noteCacheSession('s', cacheSpec(), 'claude-x');
  noteCacheSession('s', cacheSpec(), 'claude-other');
  assert.equal(cacheSession('s'), null);
});

test('refresh touch is isolated to its stable cache identity', () => {
  const file = transcript([{ type: 'assistant', timestamp: iso(T), message: { model: 'claude-x' } }]);
  noteCacheRefresh('s', T + 50 * 60_000, 'prefix-1');
  assert.equal(lastCacheTouch(file, 's', 'prefix-1'), T + 50 * 60_000);
  assert.equal(lastCacheTouch(file, 's', 'prefix-2'), T);
});

test('identity and the last refresh survive a restart', async () => {
  const spec = cacheSpec();
  noteCacheSession('s', spec, 'claude-x');
  const now = Date.now();
  noteCacheRefresh('s', now, cacheSession('s')!.prefix, { readTokens: 200_000, writeTokens: 12 });
  await flushCacheSessions();
  reloadCacheTouches();
  assert.deepEqual(cacheSession('s')?.selection, actualSelection);
  assert.deepEqual(lastCacheRefresh('s'), { at: now, prefix: cachePrefixIdentity(spec), readTokens: 200_000, writeTokens: 12 });
  forgetCacheSession('s', cachePrefixIdentity(spec));
  await flushCacheSessions();
  reloadCacheTouches();
  assert.equal(cacheSession('s'), null);
});

test('stored entries too old to matter are dropped on load', async () => {
  noteCacheRefresh('old', Date.now() - 30 * 60 * 60_000, 'p', { readTokens: 1, writeTokens: 0 });
  noteCacheRefresh('new', Date.now(), 'p', { readTokens: 1, writeTokens: 0 });
  await flushCacheSessions();
  reloadCacheTouches();
  assert.equal(lastCacheRefresh('old'), null);
  assert.ok(lastCacheRefresh('new'));
});

describe('lastCacheUsage', () => {
  test('the last real request, skipping synthetic records and non-usage lines', () => {
    const usage = (read: number, write: number) => ({ input_tokens: 3, cache_read_input_tokens: read, cache_creation_input_tokens: write });
    const file = transcript([
      { type: 'assistant', timestamp: iso(T), message: { model: 'claude-x', usage: usage(100, 5) } },
      { type: 'assistant', timestamp: iso(T + 60_000), message: { model: 'claude-x', usage: usage(180_000, 900) } },
      { type: 'assistant', timestamp: iso(T + 90_000), message: { model: '<synthetic>', usage: usage(0, 0) } },
      { type: 'last-prompt' },
    ]);
    assert.deepEqual(lastCacheUsage(file), { at: T + 60_000, readTokens: 180_000, writeTokens: 900, inputTokens: 3 });
    assert.equal(lastCacheUsage(path.join(os.tmpdir(), 'no-such-transcript.jsonl')), null);
  });
});
