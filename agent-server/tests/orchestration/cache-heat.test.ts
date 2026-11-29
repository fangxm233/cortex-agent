import { describe, test, vi } from 'vitest';
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: () => null, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
import assert from 'node:assert/strict';

import { cacheHeat, type CacheHeatDeps } from '../../src/orchestration/cache-heat.js';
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
  return { keepWarm, configuredSelection: () => (f.configured === undefined ? SUBSCRIPTION : f.configured) };
}

describe('cacheHeat', () => {
  test('a warm subscription cache expires an hour after its last touch, kept warm to the expectation cap', async () => {
    const heat = await cacheHeat(session(), deps({ touched: NOW - 10 * MIN }));
    assert.deepEqual(heat, { touchedAt: NOW - 10 * MIN, expiresAt: NOW + 50 * MIN, keepWarmUntil: NOW - 20 * MIN + 16 * HOUR });
    const user = await cacheHeat(session(), deps({ expectation: 'user' }));
    assert.equal(user?.keepWarmUntil, NOW - 20 * MIN + 4 * HOUR);
    const worker = await cacheHeat(session(), deps({ expectation: 'worker' }));
    assert.equal(worker?.keepWarmUntil, NOW - 20 * MIN + 12 * HOUR);
  });

  test('no keep-warm for a small context, a session nothing will wake, or with the setting off', async () => {
    const small = session({ contextUsage: { usedTokens: 50_000, contextWindow: 1_000_000, percent: 5, accuracy: 'exact', updatedAt: '' } });
    assert.equal((await cacheHeat(small, deps()))?.keepWarmUntil, null);
    assert.equal((await cacheHeat(session(), deps({ expectation: null })))?.keepWarmUntil, null);
    assert.equal((await cacheHeat(session(), deps({ hours: 0 })))?.keepWarmUntil, null);
  });

  test('after a restart lost the identity, the configured subscription route still dates the cache', async () => {
    const heat = await cacheHeat(session(), deps({ identity: null }));
    assert.deepEqual(heat, { touchedAt: NOW - 20 * MIN, expiresAt: NOW + 40 * MIN, keepWarmUntil: null });
  });

  test('null off a Claude subscription or without a transcript', async () => {
    assert.equal(await cacheHeat(session({ backend: 'pi' }), deps()), null);
    const api = { ...SUBSCRIPTION, connection: 'api-key' };
    assert.equal(await cacheHeat(session({ selection: api }), deps({ identity: null, configured: api })), null);
    assert.equal(await cacheHeat(session(), deps({ touched: null })), null);
  });
});
