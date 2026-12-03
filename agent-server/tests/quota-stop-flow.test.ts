// End to end below the CLI: an account past its five-hour stop threshold arms the throttle, a turn
// the quota-stop hook ended reports as rate-limited, and it lands in the same resume paths a turn
// the provider refused does. Keep-warm refreshes are not held back by the stop.
import { afterEach, beforeEach, expect, test } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_DIR, QUOTA_STOP_FILE } from '../src/core/paths.js';
import { resetSettingsForTests, updateSettings } from '../src/core/settings.js';
import type { AgentResult } from '../src/core/types/agent-types.js';
import type { EngineSelection } from '../src/domain/agents/engine-selection.js';
import { ClaudeEngineSession, type ClaudeEngineSessionHost } from '../src/agent-adapter/claude/engine.js';
import { disposeQuotaAdmission, initQuotaAdmission } from '../src/domain/costs/quota-admission.js';
import { disposeQuotaStop, initQuotaStop, noteQuotaStopReading, quotaStopMessage } from '../src/domain/costs/quota-stop.js';
import {
  initRateLimitThrottle, isProviderRateLimited, _testReset as resetThrottle,
} from '../src/domain/costs/rate-limit-throttle.js';
import { initResumeRegistry, pendingResumes, _testReset as resetResumes } from '../src/domain/costs/resume-registry.js';
import { handleDefaultAgentResult } from '../src/orchestration/turn/terminal.js';
import { DeferredDeliveries } from '../src/orchestration/deferred-delivery.js';
import { DeferredDeliveryRepo } from '../src/store/deferred-delivery-repo.js';
import { cacheRefreshBlocked } from '../src/orchestration/cache-keep-warm.js';
import { MockAdapter } from '../src/platform/testing.js';
import { engineSpecFixture } from './engine-spec-fixture.js';

const RESET = Math.floor(Date.now() / 1000) + 3600;
const selection: EngineSelection = {
  backend: 'claude', provider: null, connection: 'subscription', model: 'claude-opus-4-6', thinking: null,
};
let adapter: MockAdapter;

beforeEach(async () => {
  await updateSettings({ providerRateLimits: { anthropic: { accounts: {
    subscription: { windows: [{ type: 'five_hour', enabled: true, threshold: 0.8, stopThreshold: 0.97 }] },
  } } } });
  adapter = new MockAdapter({ adminChannel: 'admin' });
  await initRateLimitThrottle(adapter as any, { save: async () => {}, load: async () => null } as any);
  await initResumeRegistry({ save: async () => {}, load: async () => [] });
  await initQuotaAdmission({
    persistence: { load: async () => [], save: async () => {} },
    loadUsage: async () => [{
      provider: 'anthropic', route: 'subscription', billing: 'subscription', displayName: 'Claude', modes: [],
      observedAt: Date.now(), freshness: 'live', windows: [{ type: 'five_hour', utilization: 0.98, resetsAt: RESET }],
    }],
  });
  await initQuotaStop();
  await noteQuotaStopReading({ provider: 'anthropic', route: 'subscription', utilization: 0.98, resetsAt: RESET, observedAt: Date.now() });
});

afterEach(() => {
  disposeQuotaStop();
  disposeQuotaAdmission();
  resetThrottle();
  resetResumes();
  resetSettingsForTests();
  rmSync(path.join(CONFIG_DIR, 'settings.json'), { force: true });
  rmSync(QUOTA_STOP_FILE, { force: true });
});

/** What the engine hands the run when the hook ended the turn, stamped the way the run stamps it. */
async function stoppedResult(): Promise<AgentResult> {
  const host: ClaudeEngineSessionHost = {
    sessionId: 'backend-1', lastTokenUsage: null, lastModelName: null, modelName: 'claude-opus-4-6',
    sendMessage: async () => ({ sessionId: 'backend-1', rateLimited: false, rateLimitMessage: null, hookStopped: true } as AgentResult),
    injectUserMessage: () => false, setInjectionAckSink: () => {}, setBackgroundTurnSink: () => {},
    compact: async () => { throw new Error('not used'); }, close: () => {}, kill: () => false, isAlive: () => true,
  };
  const spec = engineSpecFixture({ sessionId: 'backend-1', connection: 'subscription' });
  const result = await new ClaudeEngineSession(host, spec, 'flow', (route) => quotaStopMessage('anthropic', route))
    .run({ text: 'work' }, { awaitBackground: 'none' }).result;
  return { ...result, rateLimitProvider: 'anthropic', rateLimitRoute: 'subscription' };
}

test('the stop arms the throttle and publishes the state file', () => {
  expect(isProviderRateLimited('anthropic', 'subscription')).toBe(true);
  expect(existsSync(QUOTA_STOP_FILE)).toBe(true);
});

test('a hook-stopped direct turn is queued to resume on its channel', async () => {
  const result = await stoppedResult();
  expect(result.rateLimited).toBe(true);
  const outcome = await handleDefaultAgentResult({
    result, channel: 'web:stopped', adapter: adapter as any, statusMsg: { conduit: 'web:stopped', messageId: 's1' } as any,
    startTime: Date.now(), userMessage: 'monitor fired', executionId: null, sessionId: 'track-1',
    threadAnchorId: null, messageTs: null, callbacks: { onAssistantMsg: () => {} },
  });
  expect(outcome).toBe('rate-limited');
  expect(pendingResumes().map((entry) => [entry.kind, entry.channel, entry.provider]))
    .toEqual([['direct', 'web:stopped', 'anthropic::subscription']]);
});

test('a hook-stopped deferred turn keeps its batch pending for continuation', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-stop-deferred-'));
  try {
    const repo = new DeferredDeliveryRepo(path.join(directory, 'deliveries.json'));
    const target = { sessionId: 'track-2', channel: 'web:deferred', backend: 'claude' as const, backendSessionId: 'backend-1' };
    await repo.putIfAbsent({ id: 'event-1', target, origin: 'worker-result', text: 'report', createdAt: 1 });
    const batch = (await repo.claimBatch('track-2'))!;
    const receipt = new DeferredDeliveries(repo).receipt(batch);
    receipt.onEvent({ type: 'input_consumed', backendSessionId: 'backend-1' } as any);
    await receipt.complete(await stoppedResult());
    expect((await repo.pendingTargets()).map((pending) => pending.sessionId)).toEqual(['track-2']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('keep-warm refreshes still run while the account is stopped', () => {
  expect(cacheRefreshBlocked(selection)).toBe(false);
});
