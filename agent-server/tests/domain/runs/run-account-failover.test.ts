// A run whose login is rate-limited starts on another login when account failover is on — the
// session's selection untouched, the switch announced on its first run only — and is exactly what
// it was before when the switch is off. The throttle and the settings are the real ones; only the
// provider's logins are injected (the catalog and the credential store are not under test here).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResult } from '../../../src/core/types/agent-types.js';
import type { RunAttempt } from '../../../src/domain/runs/attempt.js';
import type { RunEvent } from '../../../src/domain/runs/events.js';
import type { RunRequest } from '../../../src/domain/runs/request.js';
import { loadThrottleHome } from './throttle-fixture.js';

import type { QuotaPause } from '../../../src/domain/costs/quota-admission.js';
const quota = vi.hoisted(() => ({ pause: vi.fn((): QuotaPause | null => null) }));
vi.mock('@domain/costs/quota-admission.js', () => ({ quotaPauseFor: quota.pause, recordQuotaRejection: vi.fn(), observeQuotaUsage: vi.fn() }));
const attempt = vi.hoisted(() => ({ startAttempt: vi.fn() }));

vi.mock('@domain/runs/attempt.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, startAttempt: attempt.startAttempt };
});

vi.mock('@domain/runs/account-failover.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/domain/runs/account-failover.js')>();
  const deps = { logins: () => ['subscription', 'school'], billingOf: () => 'subscription' };
  return {
    ...original,
    preflightFailover: (selection: Parameters<typeof original.preflightFailover>[0], options = {}) =>
      original.preflightFailover(selection, { ...options, ...deps }),
    loginLabel: (selection: { connection: string | null }) => `login:${selection.connection}`,
  };
});

const home = await loadThrottleHome('run-account-failover-test');
const { updateSettings } = await import('../../../src/core/settings.js');
const { startRun } = await import('../../../src/domain/runs/service.js');
const { _resetFailoverAnnouncements } = await import('../../../src/domain/runs/account-failover.js');
const { _resetLoginFallbackAnnouncements } = await import('../../../src/domain/runs/login-fallback.js');
const { runRequestFixture } = await import('../../run-request-fixture.js');
const { writeConnections } = await import('../../../src/core/connections-file.js');
writeConnections([{ id: 'school', backend: 'claude', type: 'account', label: 'School' }]);

afterAll(async () => {
  const { flushAllRepositories } = await import('../../../src/core/json-repository.js');
  await flushAllRepositories();
  home.dispose();
});
beforeEach(() => {
  quota.pause.mockReset().mockReturnValue(null);
  attempt.startAttempt.mockReset();
  attempt.startAttempt.mockImplementation(() => attemptOutcome());
  _resetFailoverAnnouncements();
  _resetLoginFallbackAnnouncements();
});
afterEach(() => updateSettings({ accountFailover: false }));

const DONE: AgentResult = {
  sessionId: 's', total_cost_usd: 0, num_turns: 1, rateLimited: false, rateLimitMessage: null,
  planFilePath: null, enteredPlanMode: false, exitedPlanMode: false, finalOutput: 'ok',
};

function attemptOutcome(): RunAttempt {
  const foreground = Promise.resolve(DONE);
  return {
    engine: {
      backend: 'claude', backendSessionId: null, run: () => ({}), steer: () => ({ accepted: false }),
      ingestExternal: () => false, respondToDialog: () => false, compact: async () => ({}),
      close: async () => {}, kill: () => true,
    },
    engineRun: {}, spec: {}, backend: 'claude', identity: null,
    foreground, settled: foreground, backendSessionId: null, kill: () => true,
  } as unknown as RunAttempt;
}

function request(isUserInitiated: boolean, channel = 'web:failover'): RunRequest {
  return runRequestFixture(
    { channel, project: 'general', trigger: 'user', promptText: 'hello', isUserInitiated },
    { backend: 'claude', provider: null, model: 'claude-sonnet-4-6', connection: 'subscription' },
  );
}

async function run(req: RunRequest) {
  const events: RunEvent[] = [];
  const handle = startRun(req, [{ onEvent: (event) => { events.push(event); } }]);
  const result = await handle.settled.catch((error: unknown) => error as AgentResult);
  const started = attempt.startAttempt.mock.calls.at(-1)?.[0] as { attempt: { connection: string } } | undefined;
  const notices = events.filter((event) => event.type === 'assistant_text' && (event as { noticeLevel?: string }).noticeLevel === 'info');
  return { handle, result, started: attempt.startAttempt.mock.calls.length > 0 ? started : undefined, notices };
}

function pauseRoutes(routes: string[], kind: 'soft' | 'hard' = 'hard'): void {
  quota.pause.mockImplementation((...args: unknown[]) => {
    const [selection, purpose] = args as [RunRequest['selection'], string];
    if (!routes.includes(selection.connection ?? '') || (kind === 'soft' && purpose !== 'automatic')) return null;
    return { kind, provider: 'anthropic', route: selection.connection!, windows: [] };
  });
}

describe('quota admission at the actual attempt', () => {
  beforeEach(() => home.rl._testReset());

  it('stops background work at a hard quota without opening a backend; a person\'s turn still opens', async () => {
    pauseRoutes(['subscription']);
    expect((await run(request(false))).result.rateLimited).toBe(true);
    expect(attempt.startAttempt).not.toHaveBeenCalled();
    expect((await run(request(true))).started?.attempt.connection).toBe('subscription');
  });

  it('soft quota blocks automatic context even when the old flag says user initiated', async () => {
    pauseRoutes(['subscription'], 'soft');
    const req = request(true);
    req.context.quotaPurpose = 'automatic';
    expect((await run(req)).result.rateLimited).toBe(true);
    expect(attempt.startAttempt).not.toHaveBeenCalled();
    expect((await run(request(true))).result.rateLimited).toBe(false);
  });

  it('uses authorized failover for quota and excludes blocked candidates', async () => {
    await updateSettings({ accountFailover: true });
    pauseRoutes(['subscription']);
    expect((await run(request(true))).started?.attempt.connection).toBe('school');
    attempt.startAttempt.mockClear();
    pauseRoutes(['subscription', 'school']);
    expect((await run(request(false))).result.rateLimited).toBe(true);
    expect(attempt.startAttempt).not.toHaveBeenCalled();
    expect((await run(request(true))).started?.attempt.connection).toBe('subscription');
  });

  it('rechecks the chosen failover candidate immediately before opening it', async () => {
    await updateSettings({ accountFailover: true });
    let candidateChecks = 0;
    quota.pause.mockImplementation((...args: unknown[]) => {
      const [selection] = args as [RunRequest['selection']];
      if (selection.connection === 'school' && ++candidateChecks === 1) return null;
      return { kind: 'hard', provider: 'anthropic', route: selection.connection!, windows: [] };
    });
    expect((await run(request(false))).result.rateLimited).toBe(true);
    expect(attempt.startAttempt).not.toHaveBeenCalled();
  });

  it('pins and checks a computed Claude connection rather than only a null session choice', async () => {
    pauseRoutes(['subscription']);
    const req = request(false);
    req.selection = { ...req.selection, connection: null };
    expect((await run(req)).result.rateLimited).toBe(true);
    expect(attempt.startAttempt).not.toHaveBeenCalled();
    expect(quota.pause).toHaveBeenCalledWith(expect.objectContaining({ connection: 'subscription' }), 'automatic');
  });
});

describe('when the conversation\'s own login has to be signed in again', () => {
  const standIn = (channel?: string): RunRequest => ({ ...request(true, channel), standsInFor: 'School' });

  it('tells the web chat once which login runs instead, and again after it was back', async () => {
    const first = await run(standIn());
    expect(first.started?.attempt.connection).toBe('subscription');
    expect(first.notices).toHaveLength(1);
    expect(JSON.stringify(first.notices[0])).toMatch(/School.*login:subscription/);
    expect((await run(standIn())).notices).toEqual([]);
    expect((await run(request(true))).notices).toEqual([]);
    expect((await run(standIn())).notices).toHaveLength(1);
  });

  it('stays out of other channels', async () => {
    expect((await run(standIn('C-slack'))).notices).toEqual([]);
  });
});

describe('with account failover off', () => {
  it('blocks background work on a limited login and runs a person\'s turn on it, as before', async () => {
    await home.initThrottle(['subscription']);
    const background = await run(request(false));
    expect(background.started).toBeUndefined();
    expect(background.result.rateLimited).toBe(true);
    const own = await run(request(true));
    expect(own.started?.attempt.connection).toBe('subscription');
    expect(own.notices).toEqual([]);
  });
});

describe('with account failover on', () => {
  beforeEach(async () => { await updateSettings({ accountFailover: true }); });

  it('starts background work on a free login instead of blocking it', async () => {
    await home.initThrottle(['subscription']);
    const background = await run(request(false));
    expect(background.started?.attempt.connection).toBe('school');
    expect(background.handle.request.selection.connection).toBe('subscription');
    expect(background.handle.attempt.config.connection).toBe('school');
  });

  it('switches a person\'s turn too, announcing the switch on its first run only', async () => {
    await home.initThrottle(['subscription']);
    const first = await run(request(true));
    const second = await run(request(true));
    expect([first.started?.attempt.connection, second.started?.attempt.connection]).toEqual(['school', 'school']);
    expect(first.notices).toHaveLength(1);
    expect(JSON.stringify(first.notices[0])).toMatch(/login:subscription.*login:school/);
    expect(second.notices).toEqual([]);
  });

  it('goes back to the session\'s own login once it recovers, and announces a later switch again', async () => {
    await home.initThrottle(['subscription']);
    await run(request(true));
    home.rl._testReset();
    const back = await run(request(true));
    expect(back.started?.attempt.connection).toBe('subscription');
    await home.initThrottle(['subscription']);
    expect((await run(request(true))).notices).toHaveLength(1);
  });

  it('waits as before when every login is limited', async () => {
    await home.initThrottle(['subscription', 'school']);
    const background = await run(request(false));
    expect(background.started).toBeUndefined();
    expect((await run(request(true))).started?.attempt.connection).toBe('subscription');
  });
});
