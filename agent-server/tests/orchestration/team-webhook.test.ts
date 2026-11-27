import { afterEach, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { CONFIG_DIR } from '../../src/core/paths.js';
import { modelsRepo } from '../../src/store/models-repo.js';
import { resetSettingsForTests } from '../../src/core/settings.js';
import { handleTeamWebhook, type TeamWebhookDeps } from '../../src/orchestration/team-webhook.js';
import {
  _resetTeamState, clearDispatch, describeTeam, noteWorkerRequest, workerNameForRequest, type WorkerViewDeps,
} from '../../src/orchestration/team-state.js';
import { MAX_RUNNING_WORKERS } from '../../src/domain/sessions/team.js';
import type {
  ApplySelectionRequest, ApplySelectionResult,
} from '../../src/domain/agents/model-selection.js';
import type { EngineSelection } from '../../src/domain/agents/engine-selection.js';
import { resolveSelection } from '../../src/domain/agents/resolve-selection.js';
import type { CredentialInventory } from '../../src/domain/connections/inventory.js';
import type { CatalogSnapshot } from '../../src/domain/models/catalog.js';

/** One Claude connection, the subscription; a catalog that vouches for no model's levels. */
const SUBSCRIPTION_ONLY = {
  claudeConnections: () => [{ id: 'subscription' }],
  findClaude: (id: string) => (id === 'subscription' ? { id } : null),
  defaultClaudeConnection: () => 'subscription',
} as unknown as CredentialInventory;
const OPEN_CATALOG = (): CatalogSnapshot => ({
  routes: [{
    backend: 'claude', provider: null, connections: ['subscription'], models: [],
    source: 'builtin', modelThinking: {}, modelConnections: {},
  }],
  piPending: false,
  thinkingLevels: { claude: ['low', 'medium', 'high', 'xhigh', 'max'], pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
});

function session(id: string, extra: Record<string, unknown> = {}): any {
  return {
    sessionId: id, channel: `web:${id}`, origin: 'direct', projectId: 'proj',
    backend: 'claude', kind: 'local', createdAt: '', lastUsedAt: '', label: null, selection: null,
    ...extra,
  };
}

interface World {
  sessions: Map<string, any>;
  running: Set<string>;
  pending: Map<string, { id: string }[]>;
  waitpoints: Map<string, number>;
  monitors: Map<string, number>;
  routine: string[];
  /** boardJoined calls, as `<boardId>:<sessionId>`. */
  joined: string[];
  delivered: Array<{ channel: string; text: string; origin: string }>;
  cancelled: string[];
  answered: any[];
  records: Map<string, any>;
  /** What each channel runs; the lead's is seeded, a worker's is what spawn applied. */
  selections: Map<string, EngineSelection>;
  applied: ApplySelectionRequest[];
  /** When set, the next applySelection refuses with this. */
  refuse: Partial<ApplySelectionResult> | null;
  /** The server refuses new turns ahead of a restart. */
  held: boolean;
  /** No default or favorite on any backend. */
  noDefaults: boolean;
  deps: TeamWebhookDeps;
}

function world(): World {
  const w = {
    sessions: new Map<string, any>([['lead', session('lead')]]),
    running: new Set<string>(),
    pending: new Map<string, { id: string }[]>(),
    waitpoints: new Map<string, number>(),
    monitors: new Map<string, number>(),
    routine: [] as string[],
    joined: [] as string[],
    delivered: [] as World['delivered'],
    cancelled: [] as string[],
    answered: [] as any[],
    records: new Map<string, any>(),
    selections: new Map<string, EngineSelection>([['web:lead', {
      backend: 'claude', model: 'claude-opus-5', provider: null,
      thinking: 'high', connection: 'subscription',
    }]]),
    applied: [] as ApplySelectionRequest[],
    refuse: null,
    held: false,
    noDefaults: false,
  } as World;
  let next = 0;
  const listWorkers = async (leadId: string) => [...w.sessions.values()].filter(s => s.teamLeadId === leadId);
  const viewDeps: WorkerViewDeps = {
    isRunning: (id) => w.running.has(id),
    isQueued: () => false,
    pendingInteractions: (channel) => w.pending.get(channel) ?? [],
    openWaitpoints: async (id) => w.waitpoints.get(id) ?? 0,
    monitors: async (id) => w.monitors.get(id) ?? 0,
    history: async () => null,
    now: () => 0,
  };
  w.deps = {
    sessions: {
      getById: async (id: string) => w.sessions.get(id) ?? null,
      listWorkers,
      rename: async (id: string, label: string) => { const s = w.sessions.get(id); s.label = label; return s; },
      bindBoard: async (id: string, boardId: string) => { const s = w.sessions.get(id); s.boardId = boardId; return s; },
    } as any,
    createSession: async (opts) => {
      const id = opts.sessionId;
      w.sessions.set(id, session(id, {
        teamLeadId: opts.teamLeadId, workerName: opts.workerName, workerBrief: opts.workerBrief,
        selection: opts.selection, projectId: opts.projectId, boardId: opts.boardId,
      }));
      return { sessionId: id, channel: `web:${id}` };
    },
    newSessionId: () => `w${++next}`,
    boardJoined: async (boardId, worker) => { w.joined.push(`${boardId}:${worker.sessionId}`); },
    deliver: (opts) => { w.delivered.push(opts as any); },
    cancel: async (channel) => { w.cancelled.push(channel); return 1; },
    readSelection: (channel) => w.selections.get(channel)!,
    resolveSelection: (layers, partial) => resolveSelection({
      ...layers,
      defaults: {
        selection: () => (w.noDefaults ? null : { backend: 'claude', model: 'default-model', provider: null, thinking: null, connection: 'subscription' }),
        forBackend: (backend) => (w.noDefaults ? null : { backend, model: 'default-model', provider: backend === 'pi' ? 'deepseek' : null }),
      },
      memory: () => ({}),
      inventory: SUBSCRIPTION_ONLY,
      catalog: OPEN_CATALOG,
    }, partial),
    applySelection: async (request) => {
      w.applied.push(request);
      if (w.refuse) return { ok: false, ...w.refuse } as ApplySelectionResult;
      const selection: EngineSelection = {
        backend: request.backend!,
        model: request.model ?? 'default-model', provider: request.provider ?? null,
        thinking: request.thinking ?? null, connection: request.connection ?? null,
      };
      w.selections.set(request.channel, selection);
      return { ok: true, backendChanged: false, ...selection };
    },
    interactions: { get: (id: string) => w.records.get(id) ?? null },
    answerQuestion: (id, answers) => { w.answered.push({ id, answers }); return 'resolved'; },
    questionTexts: (id) => (id === 'ask-2' ? ['Which?', 'Why?'] : null),
    respondPlan: (id, approved, feedback) => { w.answered.push({ id, approved, feedback }); return 'already-resolved'; },
    // Dispatches mark a worker running for a while; the clock is pinned past that window here so the
    // tests below decide "running" explicitly.
    describeTeam: (id) => describeTeam(id, { ...viewDeps, now: () => Number.MAX_SAFE_INTEGER }, listWorkers),
    held: () => w.held,
    markRoutine: (id: string) => {
      if (!w.running.has(id)) return false;
      w.routine.push(id);
      return true;
    },
    now: () => 1000,
  };
  return w;
}

const call = (w: World, data: Record<string, unknown>) => handleTeamWebhook({ sessionId: 'lead', ...data }, w.deps);

beforeEach(() => {
  writeFileSync(`${CONFIG_DIR}/models.json`, JSON.stringify({
    default: { backend: 'claude', model: 'opus', provider: null, thinking: null, connection: 'subscription' }, favorites: [],
  }));
  modelsRepo.invalidate();
  process.env.CORTEX_TEAM_ENABLED = '1';
  resetSettingsForTests();
  _resetTeamState();
});

afterEach(() => {
  delete process.env.CORTEX_TEAM_ENABLED;
  resetSettingsForTests();
});

test('every action refuses a caller that is not a lead', async () => {
  const w = world();
  w.sessions.set('slack', session('slack', { channel: 'slack:C1' }));
  w.sessions.set('worker', session('worker', { teamLeadId: 'lead', workerName: 'x' }));
  for (const sessionId of ['slack', 'worker', 'missing']) {
    const reply = await handleTeamWebhook({ action: 'list', sessionId }, w.deps);
    assert.equal(reply.success, false);
    assert.match(reply.error!, /team mode/);
  }
  process.env.CORTEX_TEAM_ENABLED = '0';
  resetSettingsForTests();
  assert.equal((await call(w, { action: 'list' })).success, false, 'team mode off refuses the lead too');
});

test('spawn creates a named worker under the lead and hands it the prompt as team-lead', async () => {
  const w = world();
  const reply = await call(w, { action: 'spawn', name: 'api-refactor', prompt: 'Refactor the API\nmore detail' });
  assert.equal(reply.success, true);
  const created = w.sessions.get('w1');
  assert.equal(created.teamLeadId, 'lead');
  assert.equal(created.workerName, 'api-refactor');
  assert.equal(created.workerBrief, 'Refactor the API', 'the brief is stored on the record');
  assert.equal(created.label, 'api-refactor', 'the worker is titled by its name');
  assert.deepEqual(created.selection, w.selections.get('web:lead'), 'the full lead selection is inherited');
  // The lead's own pick rides along, written before the session exists and without moving the
  // composer default.
  assert.deepEqual(w.applied, [{
    channel: 'web:w1', backend: 'claude', model: 'claude-opus-5', provider: null,
    thinking: 'high', connection: 'subscription', seedDefault: false,
  }]);
  assert.equal(created.projectId, 'proj');
  assert.deepEqual(w.delivered, [{ channel: 'web:w1', text: 'Refactor the API\nmore detail', origin: 'team-lead', deliveryId: 'team-lead:spawn:w1' }]);
  assert.equal((reply.data as any).sessionId, 'w1');

  const listed = await call(w, { action: 'list' });
  assert.match((listed.data as any).text, /api-refactor .* — Refactor the API$/m);

  // After a restart the in-memory brief is gone; the record's brings it back.
  _resetTeamState();
  const relisted = await call(w, { action: 'list' });
  assert.match((relisted.data as any).text, /api-refactor .* — Refactor the API$/m);
});

test('a spawned worker inherits the lead board, and none when the lead has none', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'plain', prompt: 'p' });
  assert.equal(w.sessions.get('w1').boardId, null);
  w.sessions.get('lead').boardId = 'b-1';
  await call(w, { action: 'spawn', name: 'boarded', prompt: 'p' });
  assert.equal(w.sessions.get('w2').boardId, 'b-1');
  assert.deepEqual(w.joined, ['b-1:w2']);
});

test('a worker sent work with no board joins the lead board; one with its own board keeps it', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'bare', prompt: 'p' });
  await call(w, { action: 'spawn', name: 'own', prompt: 'p' });
  w.sessions.get('w2').boardId = 'b-own';
  // The lead opened its board after both were spawned (and left them out, being inactive by then).
  w.sessions.get('lead').boardId = 'b-lead';

  assert.equal((await call(w, { action: 'send', worker: 'bare', message: 'go' })).success, true);
  assert.equal(w.sessions.get('w1').boardId, 'b-lead');
  assert.deepEqual(w.joined, ['b-lead:w1']);

  await call(w, { action: 'send', worker: 'own', message: 'go' });
  assert.equal(w.sessions.get('w2').boardId, 'b-own');
  await call(w, { action: 'send', worker: 'bare', message: 'again' });
  assert.deepEqual(w.joined, ['b-lead:w1'], 'a worker already on the board is not announced again');
});

test('spawn validates the name, its uniqueness and the running cap', async () => {
  const w = world();
  for (const name of ['', 'Has Caps', '-lead', 'a'.repeat(33), 'under_score']) {
    assert.equal((await call(w, { action: 'spawn', name, prompt: 'p' })).success, false, name);
  }
  await call(w, { action: 'spawn', name: 'dup', prompt: 'p' });
  const dup = await call(w, { action: 'spawn', name: 'dup', prompt: 'p' });
  assert.match(dup.error!, /already exists.*worker_send/);

  for (let i = 0; i < MAX_RUNNING_WORKERS; i++) {
    await call(w, { action: 'spawn', name: `w-${i}`, prompt: 'p' });
  }
  for (const s of w.sessions.values()) if (s.teamLeadId) w.running.add(s.sessionId);
  const capped = await call(w, { action: 'spawn', name: 'one-more', prompt: 'p' });
  assert.match(capped.error!, /already running/);
});

test('send reaches an inactive worker, injects into a busy one, and respects the cap for an idle one', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  w.sessions.get('w1').lastUsedAt = '2026-01-01T00:00:00.000Z';
  const resumed = await call(w, { action: 'send', worker: 'alpha', message: 'continue' });
  assert.equal(resumed.success, true);
  assert.match((w.delivered.at(-1) as any).deliveryId, /^team-lead:send:w1:/);
  assert.deepEqual({ ...w.delivered.at(-1), deliveryId: undefined }, { channel: 'web:w1', text: 'continue', origin: 'team-lead', deliveryId: undefined });

  for (let i = 0; i < MAX_RUNNING_WORKERS; i++) {
    await call(w, { action: 'spawn', name: `b-${i}`, prompt: 'p' });
    w.running.add(`w${i + 2}`);
  }
  assert.match((await call(w, { action: 'send', worker: 'alpha', message: 'x' })).error!, /already running/);
  w.running.add('w1');
  assert.match(((await call(w, { action: 'send', worker: 'alpha', message: 'x' })).data as any).text, /running turn/);
  assert.match((await call(w, { action: 'send', worker: 'nobody', message: 'x' })).error!, /no worker named/);
});

test('stop cancels the worker channel', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  const reply = await call(w, { action: 'stop', worker: 'alpha' });
  assert.equal(reply.success, true);
  assert.deepEqual(w.cancelled, ['web:w1']);
  assert.match((reply.data as any).text, /Stopped its running turn/);
});

test('a worker idle past the fold age lists as inactive; one running or waiting on anything does not', async () => {
  const w = world();
  for (const name of ['fresh', 'idle', 'busy', 'asking', 'armed']) await call(w, { action: 'spawn', name, prompt: 'p' });
  for (const id of ['w2', 'w3', 'w4', 'w5']) w.sessions.get(id).lastUsedAt = '2026-01-01T00:00:00.000Z';
  w.running.add('w3');
  w.pending.set('web:w4', [{ id: 'req-1' }]);
  w.waitpoints.set('w5', 1);

  const views = await w.deps.describeTeam('lead');
  assert.deepEqual(views.map(v => [v.name, v.inactive]), [
    ['fresh', false], ['busy', false], ['asking', false], ['armed', false], ['idle', true],
  ]);
  const text = ((await call(w, { action: 'list' })).data as any).text as string;
  assert.match(text, /\nInactive \(idle over 3h\): idle$/);
  assert.match(((await call(w, { action: 'list', worker: 'idle' })).data as any).text, /Status: idle \(inactive\)/);
});

test('list with a name shows the worker detail; waiting lists its request ids', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'Investigate the flake' });
  w.pending.set('web:w1', [{ id: 'req-9' }]);
  const text = ((await call(w, { action: 'list', worker: 'alpha' })).data as any).text;
  assert.match(text, /Status: waiting\(req-9\)/);
  assert.match(text, /^Model: claude claude-opus-5:high$/m);
  assert.match(text, /Brief: Investigate the flake/);
  assert.match(text, /No report yet/);
});

test('a worker with no turn running but an open waitpoint is waiting on external, not idle', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'Train the model' });
  clearDispatch('w1');
  assert.match(((await call(w, { action: 'list' })).data as any).text, /^- alpha · idle · /m);
  w.waitpoints.set('w1', 2);
  assert.match(((await call(w, { action: 'list' })).data as any).text, /^- alpha · waiting on external \(2 waitpoints\) · /m);
  assert.match(((await call(w, { action: 'list', worker: 'alpha' })).data as any).text, /^Status: waiting on external \(2 waitpoints\)$/m);
  w.running.add('w1');
  assert.match(((await call(w, { action: 'list' })).data as any).text, /^- alpha · running · /m, 'a running turn wins');
});

test('a worker whose only wake source is a monitor is waiting on external, not idle', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'Train the model' });
  clearDispatch('w1');
  w.monitors.set('w1', 1);
  assert.match(((await call(w, { action: 'list' })).data as any).text, /^- alpha · waiting on external \(1 monitor\) · /m);
  w.waitpoints.set('w1', 2);
  assert.match(((await call(w, { action: 'list', worker: 'alpha' })).data as any).text, /^Status: waiting on external \(2 waitpoints, 1 monitor\)$/m);
});

test('a forwarded request names its worker; an unknown one falls back to the interaction session', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  await call(w, { action: 'list' });
  noteWorkerRequest('req-a', 'beta');
  assert.equal(workerNameForRequest('req-a', () => null), 'beta');
  assert.equal(workerNameForRequest('req-b', (id) => (id === 'req-b' ? 'w1' : null)), 'alpha');
  assert.equal(workerNameForRequest('req-c', () => null), null);
});

test('answer only resolves requests raised by this lead’s own workers, by kind', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  w.records.set('ask-1', { id: 'ask-1', sessionId: 'w1', kind: 'ask-user', status: 'pending' });
  w.records.set('plan-1', { id: 'plan-1', sessionId: 'w1', kind: 'plan-approval', status: 'pending' });
  w.records.set('foreign', { id: 'foreign', sessionId: 'other', kind: 'ask-user', status: 'pending' });

  const asked = await call(w, { action: 'answer', request_id: 'ask-1', answers: { 'Which?': 'A' } });
  assert.equal((asked.data as any).outcome, 'resolved');
  assert.deepEqual(w.answered[0], { id: 'ask-1', answers: { 'Which?': 'A' } });

  const planned = await call(w, { action: 'answer', request_id: 'plan-1', approved: false, feedback: 'smaller' });
  assert.equal((planned.data as any).outcome, 'already-resolved');
  assert.deepEqual(w.answered[1], { id: 'plan-1', approved: false, feedback: 'smaller' });

  assert.match((await call(w, { action: 'answer', request_id: 'foreign', answers: {} })).error!, /does not belong/);
  assert.equal(((await call(w, { action: 'answer', request_id: 'gone' })).data as any).outcome, 'not-found');
  assert.match((await call(w, { action: 'answer', request_id: 'plan-1' })).error!, /approved/);
  assert.match((await call(w, { action: 'answer', request_id: 'ask-1' })).error!, /answers required/);

  w.records.set('ask-2', { id: 'ask-2', sessionId: 'w1', kind: 'ask-user', status: 'pending' });
  const partial = await call(w, { action: 'answer', request_id: 'ask-2', answers: { 'which?': 'A' } });
  assert.match(partial.error!, /exact question text; unanswered: "Which\?", "Why\?"/);
  assert.equal(w.answered.length, 2, 'an incomplete answer resolves nothing');
});

test('spawn with a model on the lead backend replaces only the fields it names', async () => {
  const w = world();
  w.selections.set('web:lead', {
    backend: 'pi', model: 'deepseek-v4', provider: 'deepseek', thinking: 'high', connection: null,
  });
  await call(w, { action: 'spawn', name: 'a', prompt: 'p', model: 'deepseek/deepseek-v4-flash' });
  assert.deepEqual(w.applied[0], {
    channel: 'web:w1', backend: 'pi', model: 'deepseek-v4-flash', provider: 'deepseek',
    thinking: null, connection: null, seedDefault: false,
  }, 'another model takes its own remembered level, as any pick does');

  await call(w, { action: 'spawn', name: 'b', prompt: 'p', model: 'openai/gpt-6:low' });
  assert.deepEqual(w.applied[1], {
    channel: 'web:w2', backend: 'pi', model: 'gpt-6', provider: 'openai',
    thinking: 'low', connection: null, seedDefault: false,
  }, 'another provider: a PI worker names no connection');

  const text = ((await call(w, { action: 'list', worker: 'b' })).data as any).text;
  assert.match(text, /^Model: pi openai\/gpt-6:low$/m);
});

test('spawn on the other backend starts from its default selection with the parsed spec', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'a', prompt: 'p', backend: 'pi', model: 'deepseek/deepseek-v4-flash:high' });
  assert.deepEqual(w.applied[0], {
    channel: 'web:w1', backend: 'pi', model: 'deepseek-v4-flash', provider: 'deepseek',
    thinking: 'high', connection: null, seedDefault: false,
  });
  assert.deepEqual(w.sessions.get('w1').selection, w.selections.get('web:w1'));

  w.selections.set('web:lead', { ...w.selections.get('web:w1')! });
  await call(w, { action: 'spawn', name: 'b', prompt: 'p', backend: 'claude', model: 'anthropic/claude-sonnet-5' });
  assert.deepEqual(w.applied[1], {
    channel: 'web:w2', backend: 'claude', model: 'claude-sonnet-5', provider: null,
    thinking: null, connection: 'subscription', seedDefault: false,
  }, 'a claude worker drops the provider segment');

  w.noDefaults = true;
  assert.match((await call(w, { action: 'spawn', name: 'c', prompt: 'p', backend: 'claude' })).error!,
    /no default or favorite for the claude backend/);
});

test('spawn uses the lead record rather than old profile mocks or changed channel state', async () => {
  const w = world();
  const own: EngineSelection = {
    backend: 'pi', model: 'deepseek-v4', provider: 'deepseek', thinking: 'high', connection: null,
  };
  Object.assign(w.sessions.get('lead'), { selection: own, profileName: 'obsolete' });
  await call(w, { action: 'spawn', name: 'a', prompt: 'p', model: 'openai/gpt-6:low' });
  assert.deepEqual(w.applied[0], {
    channel: 'web:w1', backend: 'pi', model: 'gpt-6', provider: 'openai', thinking: 'low', connection: null, seedDefault: false,
  });
  await call(w, { action: 'spawn', name: 'b', prompt: 'p' });
  assert.deepEqual(w.applied[1], { ...own, channel: 'web:w2', seedDefault: false });
});

test('spawn checks a named model against the delegation policy, as resolved, before creating anything', async () => {
  const w = world();
  const checks: unknown[] = [];
  w.deps.checkModel = (check) => {
    checks.push(check);
    if (check.model === 'openai/gpt-6') throw new Error('Model "openai/gpt-6" is not available for delegation.');
  };
  const refused = await call(w, { action: 'spawn', name: 'a', prompt: 'p', model: 'openai/gpt-6:low' });
  assert.equal(refused.success, false);
  assert.match(refused.error!, /not available for delegation/);
  assert.equal(w.applied.length, 0);

  await call(w, { action: 'spawn', name: 'b', prompt: 'p', model: 'claude-sonnet-5:high' });
  assert.deepEqual(checks[1], { backend: 'claude', model: 'claude-sonnet-5', parent: w.selections.get('web:lead') });
  await call(w, { action: 'spawn', name: 'c', prompt: 'p', backend: 'pi' });
  assert.equal(checks.length, 2, 'a worker that names no model takes the configured default unchecked');
  assert.equal(w.applied.length, 2);
});

test('spawn refuses a selection the rule rejects, and an unknown backend, creating nothing', async () => {
  const w = world();
  const unknownLevel = await call(w, { action: 'spawn', name: 'a', prompt: 'p', model: 'claude-opus-5:weird' });
  assert.equal(unknownLevel.success, false);
  assert.match(unknownLevel.error!, /invalid-thinking \(allowed: low, medium, high, xhigh, max\)/);
  assert.equal(w.applied.length, 0, 'a level the model does not take never reaches the channel');

  w.refuse = { reason: 'invalid-connection', allowed: ['subscription'] };
  const refused = await call(w, { action: 'spawn', name: 'a', prompt: 'p', model: 'claude-opus-5:high' });
  assert.equal(refused.success, false);
  assert.match(refused.error!, /invalid-connection \(allowed: subscription\)/);

  w.refuse = null;
  const bad = await call(w, { action: 'spawn', name: 'b', prompt: 'p', backend: 'gpt' });
  assert.match(bad.error!, /backend must be "claude" or "pi"/);
  assert.equal(w.applied.length, 1, 'an invalid backend never reaches the rule');
  assert.equal([...w.sessions.values()].filter(s => s.teamLeadId).length, 0);
  assert.deepEqual(w.delivered, []);
});

test('spawn and send say so while the server is about to restart, creating and delivering nothing', async () => {
  const w = world();
  w.sessions.set('old', session('old', { teamLeadId: 'lead', workerName: 'old' }));
  w.held = true;

  const spawned = await call(w, { action: 'spawn', name: 'fresh', prompt: 'p' });
  assert.equal(spawned.success, false);
  assert.match(spawned.error!, /about to restart.*the worker was not created/);
  assert.equal(w.applied.length, 0, 'no selection written for a worker that does not exist');
  assert.equal([...w.sessions.values()].filter(s => s.workerName === 'fresh').length, 0);

  const sent = await call(w, { action: 'send', worker: 'old', message: 'go' });
  assert.equal(sent.success, false);
  assert.match(sent.error!, /about to restart.*the message was not delivered/);
  assert.deepEqual(w.delivered, []);

  w.held = false;
  assert.equal((await call(w, { action: 'send', worker: 'old', message: 'go' })).success, true);
  assert.equal(w.delivered.length, 1);
});

test('mark_routine outside a live turn marks nothing, so no later report is hidden', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  const idle = await handleTeamWebhook({ action: 'routine', sessionId: 'w1' }, w.deps);
  assert.equal(idle.success, false);
  assert.match(idle.error!, /no turn in progress/);
  assert.deepEqual(w.routine, []);
});

test('mark_routine is the one action a worker may call, and only a worker', async () => {
  const w = world();
  await call(w, { action: 'spawn', name: 'alpha', prompt: 'p' });
  w.running.add('w1');
  const marked = await handleTeamWebhook({ action: 'routine', sessionId: 'w1' }, w.deps);
  assert.equal(marked.success, true);
  assert.match((marked.data as any).text, /does not wake it/);
  assert.deepEqual(w.routine, ['w1']);
  const byLead = await call(w, { action: 'routine' });
  assert.equal(byLead.success, false);
  assert.match(byLead.error!, /only available to a team worker/);
  assert.equal((await handleTeamWebhook({ action: 'spawn', sessionId: 'w1', name: 'x', prompt: 'p' }, w.deps)).success, false,
    'a worker cannot use the lead tools');
  assert.deepEqual(w.routine, ['w1']);
});
