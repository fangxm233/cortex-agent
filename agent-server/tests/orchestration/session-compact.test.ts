import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compactSessionContext,
  onContextAutoCompacted,
  type CompactSessionDeps,
} from '../../src/orchestration/session-compact.js';
import { forgetInjectedContext } from '../../src/domain/memory/context-caches.js';

const BASE_SESSION = {
  sessionId: 'track-1',
  backendSessionId: 'backend-1',
  projectId: 'nimbus',
  channel: 'web:track-1',
  backend: 'pi',
  selection: { backend: 'pi', provider: 'deepseek', model: 'v4', thinking: null, mode: 'deepseek' },
  contextUsage: {
    usedTokens: 120000,
    contextWindow: 200000,
    percent: 60,
    accuracy: 'estimate' as const,
    updatedAt: '2026-07-28T00:00:00.000Z',
  },
};

interface Log {
  compact: unknown[];
  snapshots: unknown[];
  events: unknown[];
  boardBlockCleared?: string[];
  allowedPathsCleared?: string[];
  workerBlockCleared?: string[];
}

function makeDeps(log: Log, overrides: Partial<CompactSessionDeps> = {}): CompactSessionDeps {
  return {
    sessions: {
      getById: async () => ({ ...BASE_SESSION } as any),
      updateContextUsage: async (sessionId, usage) => { log.snapshots.push({ sessionId, usage }); },
      clearBoardBlockDelivery: async (sessionId) => {
        (log.boardBlockCleared ??= []).push(sessionId);
      },
      clearAllowedPathsBlockDelivery: async (sessionId) => {
        (log.allowedPathsCleared ??= []).push(sessionId);
      },
      clearWorkerBlockDelivery: async (sessionId) => {
        (log.workerBlockCleared ??= []).push(sessionId);
      },
    },
    engineBusy: () => false,
    queue: {
      has: () => false,
      run: async (_channel, fn) => fn(),
    },
    supports: () => true,
    compactAgent: async (session, backendSessionId) => {
      log.compact.push({ sessionId: session.sessionId, backendSessionId });
      return {
        status: 'compacted', tokensBefore: 120000, estimatedTokensAfter: 18000,
        contextUsage: { usedTokens: 19000, contextWindow: 200000, percent: 9.5, accuracy: 'estimate' },
        usage: null,
      };
    },
    publish: (event) => { log.events.push(event); },
    now: () => '2026-07-28T01:00:00.000Z',
    ...overrides,
  };
}

function freshLog(): Log {
  return { compact: [], snapshots: [], events: [] };
}

test('missing stable session returns not-found without touching the backend', async () => {
  const log = freshLog();
  const deps = makeDeps(log, {
    sessions: {
      ...makeDeps(log).sessions,
      getById: async () => null,
    },
  });
  assert.deepEqual(await compactSessionContext('missing', deps), { ok: false, reason: 'not-found' });
  assert.equal(log.compact.length, 0);
});

test('no backend history is a harmless not-needed outcome and spawns no control process', async () => {
  const log = freshLog();
  const deps = makeDeps(log, {
    sessions: {
      ...makeDeps(log).sessions,
      getById: async () => ({ ...BASE_SESSION, backendSessionId: null } as any),
    },
  });
  const result = await compactSessionContext('track-1', deps);
  assert.deepEqual(result, { ok: true, status: 'not-needed', contextUsage: BASE_SESSION.contextUsage });
  assert.equal(log.compact.length, 0);
});

test('unsupported and every busy source reject before compaction', async () => {
  for (const overrides of [
    { supports: () => false },
    { engineBusy: () => true },
    { queue: { has: () => true, run: async (_channel: string, fn: () => Promise<any>) => fn() } },
  ]) {
    const log = freshLog();
    const result = await compactSessionContext('track-1', makeDeps(log, overrides as any));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, overrides.supports ? 'unsupported' : 'running');
    assert.equal(log.compact.length, 0);
  }
});

test('a second compact sees the first queue reservation and returns running', async () => {
  const log = freshLog();
  let queued = false;
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const didStart = new Promise<void>((resolve) => { started = resolve; });
  const deps = makeDeps(log, {
    queue: {
      has: () => queued,
      run: async (_channel, fn) => {
        queued = true;
        try { return await fn(); } finally { queued = false; }
      },
    },
    compactAgent: async (session, backendSessionId) => {
      log.compact.push({ sessionId: session.sessionId, backendSessionId });
      started();
      await blocked;
      return {
        status: 'compacted', tokensBefore: 120000, estimatedTokensAfter: 18000,
        contextUsage: null, usage: null,
      };
    },
  });

  const first = compactSessionContext('track-1', deps);
  await didStart;
  assert.deepEqual(await compactSessionContext('track-1', deps), { ok: false, reason: 'running' });
  release();
  assert.equal((await first).ok, true);
  assert.equal(log.compact.length, 1);
});

test('successful PI compact persists post stats and publishes semantic session event', async () => {
  const log = freshLog();
  const result = await compactSessionContext('track-1', makeDeps(log));
  const contextUsage = {
    usedTokens: 19000, contextWindow: 200000, percent: 9.5, accuracy: 'estimate' as const,
    updatedAt: '2026-07-28T01:00:00.000Z',
  };
  assert.deepEqual(result, { ok: true, status: 'compacted', contextUsage });
  assert.deepEqual(log.compact, [{ sessionId: 'track-1', backendSessionId: 'backend-1' }]);
  assert.deepEqual(log.snapshots, [{ sessionId: 'track-1', usage: contextUsage }]);
  assert.deepEqual(log.events, [{
    sessionId: 'track-1', channel: 'web:track-1', status: 'compacted', contextUsage,
  }]);
});

test('successful compact without post stats clears stale context, while not-needed preserves it', async () => {
  const clearedLog = freshLog();
  const cleared = await compactSessionContext('track-1', makeDeps(clearedLog, {
    compactAgent: async () => ({
      status: 'compacted', tokensBefore: 64000, estimatedTokensAfter: null,
      contextUsage: null, usage: null,
    }),
  }));
  assert.deepEqual(cleared, { ok: true, status: 'compacted', contextUsage: null });
  assert.deepEqual(clearedLog.snapshots, [{ sessionId: 'track-1', usage: null }]);

  const noopLog = freshLog();
  const noop = await compactSessionContext('track-1', makeDeps(noopLog, {
    compactAgent: async () => ({
      status: 'not-needed', tokensBefore: null, estimatedTokensAfter: null,
      contextUsage: null, usage: null,
    }),
  }));
  assert.deepEqual(noop, { ok: true, status: 'not-needed', contextUsage: BASE_SESSION.contextUsage });
  assert.deepEqual(noopLog.snapshots, []);
  assert.deepEqual(noopLog.events, []);
});

test('a real compaction forgets that the [Board] block was already delivered', async () => {
  // The marker means "this binding's block is in the backend conversation". Compaction rewrites
  // that conversation, so the block may be gone — the next turn has to re-inject it (DR-0037 v4).
  const log = freshLog();
  await compactSessionContext('track-1', makeDeps(log));
  assert.deepEqual(log.boardBlockCleared, ['track-1']);
  assert.deepEqual(log.allowedPathsCleared, ['track-1'], 'the delivered [Authorized Paths] list goes too');
  assert.deepEqual(log.workerBlockCleared, ['track-1'], 'and the delivered [Worker] rules');

  const noopLog = freshLog();
  await compactSessionContext('track-1', makeDeps(noopLog, {
    compactAgent: async () => ({
      status: 'not-needed', tokensBefore: null, estimatedTokensAfter: null,
      contextUsage: null, usage: null,
    }),
  }));
  assert.equal(noopLog.boardBlockCleared, undefined, 'nothing was rewritten, so nothing is forgotten');
});

test('a real compaction also forgets the rules and AGENTS.md the hooks injected', async () => {
  const log = freshLog();
  const forgotten: Array<Array<string | null>> = [];
  await compactSessionContext('track-1', makeDeps(log, { forgetHookCaches: (ids) => { forgotten.push(ids); } }));
  assert.deepEqual(forgotten, [['track-1', 'backend-1']]);
});

test('an automatic compaction forgets the same delivered context as /compact', async () => {
  const log = freshLog();
  const forgotten: Array<Array<string | null>> = [];
  const { sessions } = makeDeps(log);
  await onContextAutoCompacted('track-1', 'backend-run', { sessions, forgetHookCaches: (ids) => { forgotten.push(ids); } });
  assert.deepEqual(log.boardBlockCleared, ['track-1']);
  assert.deepEqual(log.allowedPathsCleared, ['track-1']);
  assert.deepEqual(log.workerBlockCleared, ['track-1']);
  assert.deepEqual(forgotten, [['track-1', 'backend-run', 'backend-1']], 'both the run\'s and the registry\'s backend id');
  assert.deepEqual(log.events, [], 'the engine already announced its own compaction');

  // A session the registry no longer has, or a failing store, is ignored rather than thrown.
  const missing = freshLog();
  await onContextAutoCompacted('gone', null, { sessions: { ...makeDeps(missing).sessions, getById: async () => null } });
  assert.equal(missing.boardBlockCleared, undefined);
  await onContextAutoCompacted('track-1', null, {
    sessions: { ...makeDeps(freshLog()).sessions, clearBoardBlockDelivery: async () => { throw new Error('disk'); } },
  });
});

test('forgetInjectedContext removes only the session\'s rules and AGENTS.md dedup caches', () => {
  const home = mkdtempSync(join(tmpdir(), 'cortex-ctx-cache-'));
  try {
    const rules = join(home, 'tmp', 'rules-cache');
    const agents = join(home, 'tmp', 'cortexmd-cache');
    mkdirSync(rules, { recursive: true });
    mkdirSync(agents, { recursive: true });
    for (const dir of [rules, agents]) {
      for (const id of ['track-1', 'backend-1', 'other']) writeFileSync(join(dir, `${id}.json`), '[]');
    }
    forgetInjectedContext(['track-1', 'backend-1', null, '../escape'], home);
    for (const dir of [rules, agents]) {
      assert.equal(existsSync(join(dir, 'track-1.json')), false);
      assert.equal(existsSync(join(dir, 'backend-1.json')), false);
      assert.equal(existsSync(join(dir, 'other.json')), true);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
