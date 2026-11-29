import { describe, test, vi } from 'vitest';
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: () => null, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
import assert from 'node:assert/strict';

import { cacheHeat, cacheMiss, keepWarmPlan, type CacheHeatDeps, type NextTurn } from '../../src/orchestration/cache-heat.js';
import type { KeepWarmDeps, WakeExpectation } from '../../src/orchestration/cache-keep-warm.js';
import type { EngineSelection } from '../../src/domain/agents/engine-selection.js';
import type { Session } from '../../src/store/session-registry-repo.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-11-29T08:00:00.000Z');
const SUBSCRIPTION: EngineSelection = { backend: 'claude', provider: null, model: 'claude-x', thinking: null, connection: 'subscription' };

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'track-1', backendSessionId: 'backend-1', projectId: 'nimbus', channel: 'web:track-1', backend: 'claude',
    selection: SUBSCRIPTION,
    contextUsage: { usedTokens: 200_000, contextWindow: 1_000_000, percent: 20, accuracy: 'exact', updatedAt: '2026-11-29T07:00:00.000Z' },
    ...overrides,
  } as Session;
}

interface Fixture {
  active?: number | null;
  touched?: number | null;
  identity?: string | null;
  expectation?: WakeExpectation | null;
  configured?: EngineSelection | null;
  hours?: number;
  usage?: { at: number; readTokens: number; writeTokens: number; inputTokens: number } | null;
  refresh?: { at: number; readTokens?: number; writeTokens?: number } | null;
  next?: NextTurn | null;
}

function deps(f: Fixture = {}): CacheHeatDeps {
  const identity = f.identity === undefined ? 'prefix-1' : f.identity;
  const keepWarm = {
    settings: () => ({ hours: f.hours ?? 16, subscriptionConnections: ['subscription'] }),
    selection: (s: Session) => {
      if (!identity) throw new Error('Cache identity is unknown');
      return s.selection!;
    },
    cacheIdentity: () => identity,
    transcriptPath: (id: string) => `/transcripts/${id}.jsonl`,
    lastActivity: () => (f.active === undefined ? NOW - 20 * MIN : f.active),
    lastTouch: () => (f.touched === undefined ? NOW - 20 * MIN : f.touched),
    wakeExpectation: async () => (f.expectation === undefined ? 'pending' : f.expectation),
    now: () => NOW,
  } as unknown as KeepWarmDeps;
  return {
    keepWarm, configuredSelection: () => (f.configured === undefined ? SUBSCRIPTION : f.configured),
    lastUsage: () => f.usage ?? null, lastRefresh: () => f.refresh ?? null,
    cachedIdentity: () => (identity ? { selection: SUBSCRIPTION, prefix: identity } : null),
    nextTurn: () => (f.next === undefined ? { selection: SUBSCRIPTION, prefix: 'prefix-1', startsAt: null } : f.next),
  };
}

describe('cacheHeat', () => {
  test('a warm subscription cache expires an hour after its last touch; keep-warm plans its refreshes to the expectation cap', async () => {
    const heat = await cacheHeat(session(), deps({ touched: NOW - 10 * MIN, active: NOW - 10 * MIN }));
    assert.equal(heat?.touchedAt, NOW - 10 * MIN);
    assert.equal(heat?.expiresAt, NOW + 50 * MIN);
    assert.equal(heat?.nextRefreshAt, NOW + 40 * MIN);
    // Refreshes every 50 min from NOW+40m while within 16h of the last call; the last at NOW+15h40m.
    assert.equal(heat?.keepWarmUntil, NOW + 40 * MIN + 18 * 50 * MIN + HOUR);
    const user = await cacheHeat(session(), deps({ expectation: 'user', touched: NOW - 10 * MIN, active: NOW - 10 * MIN }));
    assert.equal(user?.keepWarmUntil, NOW + 40 * MIN + 3 * 50 * MIN + HOUR);
  });

  test('the latest request is the later of the last model call and the last keep-warm read', async () => {
    const usage = { at: NOW - 70 * MIN, readTokens: 200_000, writeTokens: 900, inputTokens: 3 };
    const refresh = { at: NOW - 20 * MIN, readTokens: 201_000, writeTokens: 0 };
    assert.deepEqual((await cacheHeat(session(), deps({ usage, refresh })))?.lastRequest,
      { at: NOW - 20 * MIN, source: 'refresh', readTokens: 201_000, writeTokens: 0, inputTokens: 0 });
    assert.deepEqual((await cacheHeat(session(), deps({ usage, refresh: { at: NOW - 80 * MIN, readTokens: 1 } })))?.lastRequest,
      { ...usage, source: 'turn' });
    assert.equal((await cacheHeat(session(), deps({ usage: null, refresh: null })))?.lastRequest, null);
  });

  test('no keep-warm for a small context, a session nothing will wake, or with the setting off', async () => {
    const small = session({ contextUsage: { usedTokens: 50_000, contextWindow: 1_000_000, percent: 5, accuracy: 'exact', updatedAt: '' } });
    assert.equal((await cacheHeat(small, deps()))?.keepWarmUntil, null);
    assert.equal((await cacheHeat(session(), deps({ expectation: null })))?.keepWarmUntil, null);
    assert.equal((await cacheHeat(session(), deps({ hours: 0 })))?.keepWarmUntil, null);
  });

  test('after a restart lost the identity, the configured subscription route still dates the cache', async () => {
    const heat = await cacheHeat(session(), deps({ identity: null }));
    assert.deepEqual(heat, { touchedAt: NOW - 20 * MIN, expiresAt: NOW + 40 * MIN, keepWarmUntil: null, nextRefreshAt: null, lastRequest: null, miss: null });
  });

  test('a warm cache the next message would not read is reported with the reason', async () => {
    assert.equal((await cacheHeat(session(), deps()))?.miss, null);
    const school = { ...SUBSCRIPTION, connection: 'school' };
    const heat = await cacheHeat(session(), deps({ next: { selection: school, prefix: 'prefix-2', startsAt: null } }));
    assert.equal(heat?.miss, 'account');
    assert.equal(heat?.expiresAt, NOW + 40 * MIN);
    // Past expiry every message misses anyway; no reason is computed.
    assert.equal((await cacheHeat(session(), deps({ touched: NOW - 70 * MIN, next: { selection: school, prefix: 'x', startsAt: null } })))?.miss, null);
  });

  test('null off a Claude subscription or without a transcript', async () => {
    assert.equal(await cacheHeat(session({ backend: 'pi' }), deps()), null);
    const api = { ...SUBSCRIPTION, connection: 'api-key' };
    assert.equal(await cacheHeat(session({ selection: api }), deps({ identity: null, configured: api })), null);
    assert.equal(await cacheHeat(session(), deps({ touched: null })), null);
  });
});

describe('keepWarmPlan', () => {
  test('next refresh at 50 minutes, the last one before the cap, warm an hour past it', () => {
    assert.deepEqual(keepWarmPlan(NOW, NOW + 4 * HOUR, NOW), { nextRefreshAt: NOW + 50 * MIN, warmUntil: NOW + 200 * MIN + HOUR });
  });

  test('none when the cap ends before the next refresh or the cache is past the refresh window', () => {
    assert.equal(keepWarmPlan(NOW, NOW + 40 * MIN, NOW), null);
    assert.equal(keepWarmPlan(NOW - 58 * MIN, NOW + 4 * HOUR, NOW), null);
    assert.deepEqual(keepWarmPlan(NOW - 52 * MIN, NOW + 30 * MIN, NOW), { nextRefreshAt: NOW, warmUntil: NOW + HOUR });
  });
});

describe('cacheMiss', () => {
  const cached = { selection: SUBSCRIPTION, prefix: 'p' };
  const next = (over: Partial<NextTurn> = {}, sel: Partial<EngineSelection> = {}): NextTurn => ({
    selection: { ...SUBSCRIPTION, ...sel }, prefix: 'p', startsAt: null, ...over,
  });
  const expires = NOW + 30 * MIN;

  test('a hit needs the same account, model, thinking and prefix', () => {
    assert.equal(cacheMiss(cached, next(), expires), null);
    assert.equal(cacheMiss(cached, next({}, { connection: 'school' }), expires), 'account');
    assert.equal(cacheMiss(cached, next({}, { model: 'claude-y' }), expires), 'model');
    assert.equal(cacheMiss(cached, next({}, { thinking: 'high' }), expires), 'model');
    assert.equal(cacheMiss(cached, next({}, { backend: 'pi' }), expires), 'model');
    assert.equal(cacheMiss(cached, next({ prefix: 'q' }), expires), 'prefix');
  });

  test('a message held by quota past the expiry misses; one released before it still hits', () => {
    assert.equal(cacheMiss(cached, next({ startsAt: expires + MIN }), expires), 'quota');
    assert.equal(cacheMiss(cached, next({ startsAt: Infinity }), expires), 'quota');
    assert.equal(cacheMiss(cached, next({ startsAt: expires - MIN }), expires), null);
  });

  test('unknown without a recorded identity or a resolvable next turn', () => {
    assert.equal(cacheMiss(null, next({ prefix: 'q' }), expires), null);
    assert.equal(cacheMiss(cached, null, expires), null);
  });
});
