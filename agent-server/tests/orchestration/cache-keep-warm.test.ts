import { afterEach, describe, test, vi } from 'vitest';
import type { QuotaPause } from '../../src/domain/costs/quota-admission.js';
const quota = vi.hoisted(() => ({ pause: vi.fn((): QuotaPause | null => null) }));
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: quota.pause, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
afterEach(() => quota.pause.mockReset());
import assert from 'node:assert/strict';

import {
  cacheRefreshBlocked, keepWarmLaunch, wakeExpectation, productionKeepWarmDeps, sweepCacheKeepWarm,
  type KeepWarmCostEntry, type KeepWarmDeps, type KeepWarmTarget, type WakeSourceDeps,
} from '../../src/orchestration/cache-keep-warm.js';
import type { CacheRefreshResult } from '../../src/agent-adapter/claude/cache-refresh.js';
import type { WorkerView } from '../../src/orchestration/team-state.js';
import type { Session } from '../../src/store/session-registry-repo.js';
import { computeTranscriptPath } from '../../src/agent-adapter/claude/transcript-path.js';
import { AGENT_CWD } from '../../src/core/paths.js';

import * as throttle from '../../src/domain/costs/rate-limit-throttle.js';
import * as requests from '../../src/orchestration/conversation-request.js';
import * as specs from '../../src/domain/runs/engine-spec.js';
import * as resolver from '../../src/domain/runs/config-resolver.js';
import { cachePrefixIdentity, noteCacheSession, resetCacheTouches } from '../../src/agent-adapter/claude/cache-touch.js';
import { engineSpecFixture } from '../engine-spec-fixture.js';

afterEach(resetCacheTouches);
const MIN = 60_000;
const NOW = Date.parse('2026-10-19T20:00:00.000Z');

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'track-1',
    backendSessionId: 'backend-1',
    projectId: 'nimbus',
    channel: 'web:track-1',
    backend: 'claude',
    selection: { backend: 'claude', provider: null, model: 'claude-x', thinking: null, connection: 'subscription' },
    contextUsage: {
      usedTokens: 165_000, contextWindow: 1_000_000, percent: 16.5, accuracy: 'exact',
      updatedAt: '2026-10-19T19:00:00.000Z',
    },
    ...overrides,
  } as Session;
}

const RESULT: CacheRefreshResult = {
  usage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 165_180, cacheWriteTokens: 1_017, cacheWrite5mTokens: 1_017, cacheWrite1hTokens: 0 },
  model: 'claude-x', costUsd: 0.041, durationMs: 6_000,
};

interface Log {
  refreshed: string[];
  queued: string[];
  noted: Array<[string, number]>;
  costs: KeepWarmCostEntry[];
}

interface Clock {
  /** Last model activity, per backend session id; absent = no transcript. */
  active: Record<string, number>;
  /** Last cache touch, per backend session id; defaults to the activity. */
  touched?: Record<string, number>;
}

function makeDeps(sessions: Session[], clock: Clock, overrides: Partial<KeepWarmDeps> = {}) {
  const log: Log = { refreshed: [], queued: [], noted: [], costs: [] };
  const deps: KeepWarmDeps = {
    listSessions: async () => sessions,
    settings: () => ({ hours: 6, subscriptionConnections: ['subscription'] }),
    selection: (s) => s.selection!,
    cacheIdentity: () => 'prefix-1',
    currentSession: async (s) => s,
    invalidate: () => {},
    transcriptPath: (id) => `/transcripts/${id}.jsonl`,
    lastActivity: (p) => clock.active[idOf(p)] ?? null,
    lastTouch: (p) => clock.touched?.[idOf(p)] ?? clock.active[idOf(p)] ?? null,
    wakeExpectation: async () => 'pending',
    busy: () => false,
    runQueued: async (channel, fn) => { log.queued.push(channel); return fn(); },
    refresh: async (target: KeepWarmTarget) => { log.refreshed.push(target.session.sessionId); return RESULT; },
    noteRefresh: (id, at) => { log.noted.push([id, at]); },
    recordCost: async (entry) => { log.costs.push(entry); },
    now: () => NOW,
    ...overrides,
  };
  return { deps, log };
}

function idOf(transcriptPath: string): string {
  return transcriptPath.replace('/transcripts/', '').replace('.jsonl', '');
}

describe('sweepCacheKeepWarm', () => {
  test('refreshes an idle session nearing the hour, records it and its cost', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } });
    assert.equal(await sweepCacheKeepWarm(deps), 1);
    assert.deepEqual(log.refreshed, ['track-1']);
    assert.deepEqual(log.queued, ['web:track-1']);
    assert.deepEqual(log.noted, [['backend-1', NOW]]);
    assert.deepEqual(log.costs, [{
      project: 'nimbus', trigger: 'cache-refresh', cost_usd: 0.041, backend: 'claude', connection: 'subscription',
      source: 'estimate', input_tokens: 2, output_tokens: 4, prompt_tokens: 166_199,
      cache_read_tokens: 165_180, cache_creation_tokens: 1_017, provider: 'anthropic', model: 'claude-x',
      session_id: 'track-1',
    }]);
  });

  test('hard quota prevents enqueueing a maintenance refresh', async () => {
    quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.queued, []);
    assert.deepEqual(log.refreshed, []);
  });

  test('a hard latch arriving in the queue prevents refresh and cost recording', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      runQueued: async (_channel, fn) => {
        quota.pause.mockReturnValue({ kind: 'hard', provider: 'anthropic', route: 'subscription', windows: [] });
        return fn();
      },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
    assert.deepEqual(log.costs, []);
  });

  test('queued execution re-resolves and gates the actual credential', async () => {
    let selection = session().selection!;
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      settings: () => ({ hours: 6, subscriptionConnections: ['subscription', 'school'] }),
      selection: () => selection,
      runQueued: async (_channel, fn) => {
        selection = { ...selection, connection: 'school' };
        quota.pause.mockImplementation((...args: unknown[]) => {
          const [candidate] = args as [typeof selection];
          return candidate.connection === 'school'
            ? { kind: 'hard', provider: 'anthropic', route: 'school', windows: [] } : null;
        });
        return fn();
      },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('cache refresh uses its weekly-aware admission purpose', async () => {
    const { deps } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } });
    assert.equal(await sweepCacheKeepWarm(deps), 1);
    assert.ok(quota.pause.mock.calls.some((args: unknown[]) => args[1] === 'cache-refresh'));
  });

  test('does nothing when the setting is 0', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      settings: () => ({ hours: 0, subscriptionConnections: ['subscription'] }),
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('skips sessions that fail a gate', async () => {
    const due = NOW - 55 * MIN;
    const pi = session({ sessionId: 'pi', backendSessionId: 'pi', backend: 'pi' });
    const small = session({
      sessionId: 'small', backendSessionId: 'small',
      contextUsage: { ...session().contextUsage!, usedTokens: 99_999 },
    });
    const noHistory = session({ sessionId: 'fresh', backendSessionId: null });
    const apiConnection = session({
      sessionId: 'api', backendSessionId: 'api',
      selection: { backend: 'claude', provider: null, model: 'claude-x', thinking: null, connection: 'api' },
    });
    const noTranscript = session({ sessionId: 'gone', backendSessionId: 'gone' });
    const { deps, log } = makeDeps([pi, small, noHistory, apiConnection, noTranscript], {
      active: { pi: due, small: due, api: due },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('skips a session whose next turn cannot resolve a selection', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      selection: () => { throw new Error('Cannot resume claude session on pi backend'); },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('skips a session nothing will wake', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      wakeExpectation: async () => null,
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('waits until the cache is 50 minutes old, counting a previous refresh', async () => {
    const active = NOW - 3 * 60 * MIN;
    const young = makeDeps([session()], { active: { 'backend-1': NOW - 49 * MIN } });
    assert.equal(await sweepCacheKeepWarm(young.deps), 0);
    const refreshedRecently = makeDeps([session()], {
      active: { 'backend-1': active }, touched: { 'backend-1': NOW - 30 * MIN },
    });
    assert.equal(await sweepCacheKeepWarm(refreshedRecently.deps), 0);
    const refreshedLongAgo = makeDeps([session()], {
      active: { 'backend-1': active }, touched: { 'backend-1': NOW - 50 * MIN },
    });
    assert.equal(await sweepCacheKeepWarm(refreshedLongAgo.deps), 1);
  });

  test('leaves a cache presumed expired alone: refreshes just under 58 minutes, not at or past it', async () => {
    const active = NOW - 3 * 60 * MIN;
    const at = (age: number) => makeDeps([session()], {
      active: { 'backend-1': active }, touched: { 'backend-1': NOW - age },
    });
    assert.equal(await sweepCacheKeepWarm(at(58 * MIN - 1).deps), 1);
    assert.equal(await sweepCacheKeepWarm(at(58 * MIN).deps), 0);
    assert.equal(await sweepCacheKeepWarm(at(70 * MIN).deps), 0);
  });

  test('after a restart lost the refresh record, a session last active 3h ago is left to its wake', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 3 * 60 * MIN } });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
  });

  test('stops once the last model activity is older than the cap', async () => {
    const touched = { 'backend-1': NOW - 55 * MIN };
    const within = makeDeps([session()], { active: { 'backend-1': NOW - 6 * 60 * MIN }, touched });
    assert.equal(await sweepCacheKeepWarm(within.deps), 1);
    const beyond = makeDeps([session()], { active: { 'backend-1': NOW - 6 * 60 * MIN - 1 }, touched });
    assert.equal(await sweepCacheKeepWarm(beyond.deps), 0);
    const shorterCap = makeDeps([session()], { active: { 'backend-1': NOW - 2 * 60 * MIN }, touched }, {
      settings: () => ({ hours: 1.5, subscriptionConnections: ['subscription'] }),
    });
    assert.equal(await sweepCacheKeepWarm(shorterCap.deps), 0);
  });

  test('caps an idle worker at 12 hours and an ordinary session at 4, both under the setting', async () => {
    const touched = { 'backend-1': NOW - 55 * MIN };
    const sweep = async (expectation: 'pending' | 'worker' | 'user', activeHoursAgo: number, hours = 16) => {
      const { deps } = makeDeps([session()], { active: { 'backend-1': NOW - activeHoursAgo * 60 * MIN }, touched }, {
        wakeExpectation: async () => expectation,
        settings: () => ({ hours, subscriptionConnections: ['subscription'] }),
      });
      return sweepCacheKeepWarm(deps);
    };
    assert.equal(await sweep('pending', 16), 1);
    assert.equal(await sweep('pending', 16.1), 0);
    assert.equal(await sweep('worker', 12), 1);
    assert.equal(await sweep('worker', 12.1), 0);
    assert.equal(await sweep('user', 4), 1);
    assert.equal(await sweep('user', 4.1), 0);
    assert.equal(await sweep('user', 3, 2), 0);
  });

  test('skips a busy channel', async () => {
    const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
      busy: (channel) => channel === 'web:track-1',
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.queued, []);
  });

  test('skips inside the queue when a turn got there first', async () => {
    const clock: Clock = { active: { 'backend-1': NOW - 55 * MIN } };
    const { deps, log } = makeDeps([session()], clock, {
      runQueued: async (_channel, fn) => { clock.active['backend-1'] = NOW - MIN; return fn(); },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 0);
    assert.deepEqual(log.refreshed, []);
    assert.deepEqual(log.noted, []);
  });

  test('a failed refresh is logged and the sweep moves on, one session at a time', async () => {
    const order: string[] = [];
    let inFlight = 0;
    const sessions = [
      session({ sessionId: 'a', backendSessionId: 'a', channel: 'web:a' }),
      session({ sessionId: 'b', backendSessionId: 'b', channel: 'web:b' }),
    ];
    const { deps, log } = makeDeps(sessions, { active: { a: NOW - 55 * MIN, b: NOW - 55 * MIN } }, {
      refresh: async (target) => {
        inFlight++;
        assert.equal(inFlight, 1);
        order.push(target.session.sessionId);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        if (target.session.sessionId === 'a') throw new Error('no result within 90000ms');
        return RESULT;
      },
    });
    assert.equal(await sweepCacheKeepWarm(deps), 1);
    assert.deepEqual(order, ['a', 'b']);
    assert.deepEqual(log.noted.map(([id]) => id), ['b']);
  });
});

describe('wakeExpectation', () => {
  function worker(status: WorkerView['status']): WorkerView {
    return {
      name: 'w', sessionId: 'w1', channel: 'web:w1', status, waitingOn: [], waitpoints: 0, monitors: 0,
      brief: null, lastReport: null, userTouched: false, inactive: false,
    };
  }

  function wakeDeps(overrides: Partial<WakeSourceDeps> = {}): WakeSourceDeps {
    return {
      backgroundRuns: () => false,
      openWaitpoints: async () => 0,
      monitors: async () => 0,
      isLead: () => false,
      isWorker: () => false,
      team: async () => [],
      quotaWait: async () => false,
      ...overrides,
    };
  }

  test('nothing pending: the user may come back, but not to a scheduled run', async () => {
    assert.equal(await wakeExpectation(session(), wakeDeps()), 'user');
    assert.equal(await wakeExpectation(session({ kind: 'scheduled' }), wakeDeps()), null);
  });

  test('a background run of its own', async () => {
    const deps = wakeDeps({ backgroundRuns: (id) => id === 'track-1' });
    assert.equal(await wakeExpectation(session(), deps), 'pending');
  });

  test('an open waitpoint it owns', async () => {
    const deps = wakeDeps({ openWaitpoints: async (id, channel) => (id === 'track-1' && channel === 'web:track-1' ? 1 : 0) });
    assert.equal(await wakeExpectation(session(), deps), 'pending');
  });

  test('a running monitor it owns', async () => {
    const deps = wakeDeps({ monitors: async (id, channel) => (id === 'track-1' && channel === 'web:track-1' ? 1 : 0) });
    assert.equal(await wakeExpectation(session(), deps), 'pending');
  });

  test('a lead with a running, waiting or externally waiting worker; not with idle ones', async () => {
    for (const status of ['running', 'waiting', 'external'] as const) {
      const deps = wakeDeps({ isLead: () => true, team: async () => [worker('idle'), worker(status)] });
      assert.equal(await wakeExpectation(session(), deps), 'pending', status);
    }
    const idle = wakeDeps({ isLead: () => true, team: async () => [worker('idle'), worker('error')] });
    assert.equal(await wakeExpectation(session(), idle), 'user');
  });

  test('a session waiting for a quota reset to resume', async () => {
    const deps = wakeDeps({ quotaWait: async (s) => s.sessionId === 'track-1' });
    assert.equal(await wakeExpectation(session(), deps), 'pending');
  });

  test('a team worker, even idle with nothing pending: its lead may send it more work', async () => {
    const deps = wakeDeps({ isWorker: (s) => s.sessionId === 'track-1' });
    assert.equal(await wakeExpectation(session(), deps), 'worker');
    const waiting = wakeDeps({ isWorker: () => true, openWaitpoints: async () => 1 });
    assert.equal(await wakeExpectation(session(), waiting), 'pending');
  });

  test('a busy worker does not count for a session that is not a lead', async () => {
    let asked = false;
    const deps = wakeDeps({ team: async () => { asked = true; return [worker('running')]; } });
    assert.equal(await wakeExpectation(session(), deps), 'user');
    assert.equal(asked, false);
  });
});

test('production keep-warm reads a clean session\'s transcript under its workspace', () => {
  const workspace = '/srv/workspaces/a1b2c3d4';
  const clean = session({ clean: true, workspaceDir: workspace });
  assert.equal(productionKeepWarmDeps.transcriptPath('backend-1', clean), computeTranscriptPath(workspace, 'backend-1'));
  assert.equal(productionKeepWarmDeps.transcriptPath('backend-1', session()), computeTranscriptPath(AGENT_CWD, 'backend-1'));
});


test('a zero-read result records spend but is not a successful cache touch', async () => {
  let invalidated = false;
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    refresh: async () => ({ ...RESULT, usage: { ...RESULT.usage, cacheReadTokens: 0 } }),
    invalidate: () => { invalidated = true; },
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.noted, []);
  assert.equal(log.costs.length, 1);
  assert.equal(invalidated, true);
});

test('an unknown cache identity is skipped without sending a fork', async () => {
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    cacheIdentity: () => null,
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.refreshed, []);
});

test.each(['model', 'prefix'])('queueing cannot change the cached %s', async (change) => {
  let selected = session().selection!;
  let prefix = 'prefix-1';
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    selection: () => selected,
    cacheIdentity: () => prefix,
    runQueued: async (_channel, fn) => {
      if (change === 'model') selected = { ...selected, model: 'claude-other' };
      else prefix = 'prefix-2';
      return fn();
    },
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.refreshed, []);
});


test.each(['seven_day', 'seven_day_overage_included', 'model_scoped'])('weekly %s warning blocks refresh before a live usage reading', (type) => {
  vi.spyOn(throttle, 'getThrottleState').mockReturnValue({ providers: [{
    provider: 'anthropic', route: 'subscription', displayName: 'Anthropic', modes: [],
    windows: [{ type, label: type === 'model_scoped' ? 'Sonnet' : undefined,
      utilization: 0.96, activatedAt: NOW / 1000 - 60, resetsAt: NOW / 1000 + 600 }],
  }] });
  const selection = { ...session().selection!, model: 'claude-sonnet-5' };
  assert.equal(cacheRefreshBlocked(selection, NOW), true);
  assert.equal(cacheRefreshBlocked({ ...selection, connection: 'other' }, NOW), false);
  if (type === 'model_scoped') assert.equal(cacheRefreshBlocked({ ...selection, model: 'claude-opus-5' }, NOW), false);
  assert.equal(cacheRefreshBlocked(selection, NOW + 601 * 1000), false);
});

test('a five-hour soft warning leaves cache refresh allowed', () => {
  vi.spyOn(throttle, 'getThrottleState').mockReturnValue({ providers: [{
    provider: 'anthropic', route: 'subscription', displayName: 'Anthropic', modes: [],
    windows: [{ type: 'five_hour', utilization: 0.9, activatedAt: NOW / 1000, resetsAt: NOW / 1000 + 600 }],
  }] });
  assert.equal(cacheRefreshBlocked(session().selection!, NOW), false);
});

test('production uses the last successful failover account, not the configured default', () => {
  const current = session();
  vi.spyOn(resolver, 'resolveRunSelection').mockReturnValue(current.selection!);
  const actual = { ...current.selection!, connection: 'work' };
  const spec = engineSpecFixture({ model: actual.model, connection: 'work', cortexContext: { selection: actual } });
  noteCacheSession('backend-1', spec, actual.model);
  assert.equal(productionKeepWarmDeps.selection(current).connection, 'work');
  assert.equal(current.selection!.connection, 'subscription');
  vi.spyOn(resolver, 'resolveRunSelection').mockReturnValue({ ...current.selection!, model: 'claude-other' });
  assert.throws(() => productionKeepWarmDeps.selection(current), /model changed/);
});

test('fork launch pins the actual selection and refuses a changed prefix', () => {
  const current = session();
  const actual = { ...current.selection!, connection: 'work' };
  const spec = engineSpecFixture({ sessionId: 'backend-1', model: actual.model, connection: 'work',
    channel: current.channel, cortexContext: { selection: actual } });
  const request = { selection: current.selection } as ReturnType<typeof requests.conversationEngineRequest>;
  vi.spyOn(requests, 'conversationEngineRequest').mockReturnValue(request);
  vi.spyOn(resolver, 'resolveRunRoute').mockReturnValue(undefined);
  vi.spyOn(specs, 'buildEngineSpec').mockImplementation((_request, selection) => {
    assert.deepEqual(selection, actual);
    return spec;
  });
  const target = { session: current, backendSessionId: 'backend-1', selection: actual, cacheIdentity: cachePrefixIdentity(spec), hours: 16 };
  const launch = keepWarmLaunch(target);
  assert.equal(launch.env.CORTEX_CONNECTION, 'work');
  assert.equal(launch.args[launch.args.indexOf('--model') + 1], actual.model);
  spec.prompt.append = 'changed prefix';
  assert.throws(() => keepWarmLaunch(target), /prefix changed/);
});

test('a rebound backend session is not refreshed after queueing', async () => {
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    currentSession: async (s) => ({ ...s, backendSessionId: 'new-backend' }),
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.refreshed, []);
});

test('a different reported model does not warm the recorded identity', async () => {
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    refresh: async () => ({ ...RESULT, model: 'claude-other' }),
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.noted, []);
  assert.equal(log.costs[0].model, 'claude-other');
});


test('weekly soft pause arriving in the queue prevents the fork', async () => {
  const { deps, log } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    runQueued: async (_channel, fn) => {
      quota.pause.mockReturnValue({ kind: 'soft', provider: 'anthropic', route: 'subscription',
        windows: [{ type: 'seven_day', resetsAt: NOW / 1000 + 600 }] });
      return fn();
    },
  });
  assert.equal(await sweepCacheKeepWarm(deps), 0);
  assert.deepEqual(log.refreshed, []);
});

test('a cold miss disables further refreshes until new model activity establishes identity', async () => {
  let prefix: string | null = 'prefix-1';
  let calls = 0;
  const { deps } = makeDeps([session()], { active: { 'backend-1': NOW - 55 * MIN } }, {
    cacheIdentity: () => prefix,
    invalidate: () => { prefix = null; },
    refresh: async () => { calls++; return { ...RESULT, usage: { ...RESULT.usage, cacheReadTokens: 0 } }; },
  });
  await sweepCacheKeepWarm(deps);
  await sweepCacheKeepWarm(deps);
  assert.equal(calls, 1);
});
