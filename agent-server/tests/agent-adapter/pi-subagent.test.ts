import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import {
  createSubagentTool,
  type SubagentToolDeps,
  type SubagentUsageReport,
} from '../../src/agent-adapter/pi/subagent.js';
import { MAX_SUBAGENT_TASKS } from '../../src/core/agents/subagent/schema.js';
import type { ChildSessionHandle, ChildSessionRequest } from '../../src/agent-adapter/pi/child-session.js';
import { PI_CLEAN_WORKSPACE_ENV, PI_INTERACTION_BRIDGE_ENV } from '../../src/agent-adapter/pi/session-options.js';
import {
  createPIEventParserState,
  piEventToNormalized,
  type SubagentNotice,
} from '../../src/agent-adapter/pi/event-parser.js';

/**
 * A nested PI session, faked. `prompt()` stays pending until the test settles it, exactly as the
 * SDK's does while its run is live, so a test controls when a child finishes relative to its
 * siblings. `abort()` settles the pending run the way the SDK does: the promise comes back, and it
 * is the caller's own abort signal — not the session — that says the run was cancelled.
 */
class FakeChildSession {
  readonly prompts: string[] = [];
  abortCalls = 0;
  disposeCalls = 0;
  private readonly listeners = new Set<(event: any) => void>();
  private settle: { resolve: () => void; reject: (error: unknown) => void } | undefined;

  subscribe(listener: (event: any) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  prompt(text: string): Promise<void> {
    this.prompts.push(text);
    return new Promise<void>((resolve, reject) => { this.settle = { resolve, reject }; });
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    this.settle?.resolve();
  }

  /** Deliver one session event to every live subscriber. */
  emit(event: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** The ordinary ending: one assistant message, then the run resolves. */
  finish(
    text = 'done',
    usage: Record<string, unknown> = {},
    terminal: TerminalState = {},
  ): void {
    this.emit(assistantEvent(text, usage, terminal));
    this.settle?.resolve();
  }

  /** The run itself rejects — the SDK's way of reporting a session that could not complete. */
  fail(error: Error): void {
    this.settle?.reject(error);
  }
}

interface TerminalState {
  stopReason?: string;
  errorMessage?: string;
  model?: string;
  provider?: string;
}

interface Harness {
  root: string;
  agentDir: string;
  /** Every child session request, including the ones the factory refused. */
  calls: ChildSessionRequest[];
  /** The env each child's extensions were built over, aligned with `calls`. */
  childEnvs: NodeJS.ProcessEnv[];
  /** Only the children that got a session. */
  sessions: FakeChildSession[];
  notices: SubagentNotice[];
  /** One entry per child that reported spend, in completion order. */
  usageReports: SubagentUsageReport[];
  /** Call indexes the factory rejects instead of serving. */
  failAt: Set<number>;
  tool: any;
  cleanup: () => void;
}

function writeRole(
  agentDir: string,
  name: string,
  options: { model?: string; tools?: string } = {},
): void {
  const roleDir = path.join(agentDir, 'agents');
  fs.mkdirSync(roleDir, { recursive: true });
  const model = options.model ? `model: ${options.model}\n` : '';
  const tools = options.tools ? `tools: ${options.tools}\n` : '';
  fs.writeFileSync(path.join(roleDir, `${name}.md`), [
    '---',
    `name: ${name}`,
    `description: ${name} role`,
    model + tools + '---',
    '',
    `You are the ${name} role.`,
  ].join('\n'));
}

/** The parent's env, carrying exactly the entries a child must lose plus one it must keep. */
function parentEnv(agentDir: string): NodeJS.ProcessEnv {
  return {
    [PI_INTERACTION_BRIDGE_ENV]: '1',
    PI_CODING_AGENT_DIR: path.join(agentDir, 'not-the-child-dir'),
    CORTEX_PI_PARENT_MARKER: 'inherited',
  };
}

function createHarness(
  role: { model?: string; tools?: string } = {},
  options: { attributed?: boolean; env?: NodeJS.ProcessEnv; deps?: Partial<SubagentToolDeps> } = {},
): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pi-subagent-'));
  const agentDir = path.join(root, 'pi');
  writeRole(agentDir, 'explore', role);

  const calls: ChildSessionRequest[] = [];
  const childEnvs: NodeJS.ProcessEnv[] = [];
  const sessions: FakeChildSession[] = [];
  const notices: SubagentNotice[] = [];
  const usageReports: SubagentUsageReport[] = [];
  const failAt = new Set<number>();

  const deps: SubagentToolDeps = {
    agentDir,
    // The role table is shared with the Claude backend and no longer derived from the PI agent
    // dir, so a test that writes its own roles must say where they are.
    rolesDir: path.join(agentDir, 'agents'),
    ensureRoles: () => undefined,
    createSession: async (request): Promise<ChildSessionHandle> => {
      const index = calls.length;
      calls.push(request);
      if (failAt.has(index)) throw new Error(`child session ${index} could not start`);
      const session = new FakeChildSession();
      sessions.push(session);
      return {
        session: session as unknown as ChildSessionHandle['session'],
        dispose: () => { session.disposeCalls += 1; },
      };
    },
    childExtensions: (env) => {
      childEnvs.push(env);
      return [];
    },
    parentEnv: { ...parentEnv(agentDir), ...options.env },
    onUsage: (report) => { usageReports.push(report); },
    ...(options.attributed === false ? {} : { onEvent: (notice) => { notices.push(notice); } }),
    ...options.deps,
  };

  return {
    root,
    agentDir,
    calls,
    childEnvs,
    sessions,
    notices,
    usageReports,
    failAt,
    tool: createSubagentTool(deps) as any,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function context(root: string, model?: { id: string; provider: string }): any {
  return {
    cwd: root,
    model: model ? {
      id: model.id,
      provider: model.provider,
      api: 'anthropic-messages',
      baseUrl: 'https://example.test',
      maxTokens: 8_192,
    } : undefined,
    ui: {},
  };
}

function singleParams(overrides: Record<string, unknown> = {}) {
  return {
    description: 'Inspect code',
    prompt: 'Find the adapter entry point.',
    subagent_type: 'explore',
    ...overrides,
  };
}

function assistantEvent(
  text: string,
  usage: Record<string, unknown> = {},
  terminal: TerminalState = {},
) {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      usage,
      stopReason: terminal.stopReason ?? 'stop',
      ...(terminal.model ? { model: terminal.model } : {}),
      ...(terminal.provider ? { provider: terminal.provider } : {}),
      ...(terminal.errorMessage ? { errorMessage: terminal.errorMessage } : {}),
    },
  };
}

/** Wait until exactly `count` children hold a live session and every one of them has been prompted:
 *  a session that exists but has not been asked anything yet cannot be finished deterministically. */
async function waitForPrompts(harness: Harness, count: number): Promise<void> {
  await vi.waitFor(() => {
    assert.equal(harness.sessions.length, count);
    for (const session of harness.sessions) assert.equal(session.prompts.length, 1);
  });
}

/** The block key an event belongs to. A row carries it as attribution; `subagent_end` carries it
 *  directly, since it is a state correction for a block rather than something a child said. */
function refOf(event: any): string {
  return event.subagent?.parentToolUseId ?? event.parentToolUseId;
}

/** The notices the parent collected, put through the parent session's own event stream. This is the
 *  real seam: the Agent tool hands the runtime a notice, the runtime replays it as one raw record. */
function throughParentStream(notices: SubagentNotice[]) {
  const state = createPIEventParserState();
  return notices.flatMap((notice) => piEventToNormalized(
    { type: 'cortex_subagent_event', notice },
    state,
  ));
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('a model the delegation policy refuses fails the call before any child session starts', async () => {
  const checks: unknown[] = [];
  const harness = createHarness({}, { deps: { checkModel: (check) => {
    checks.push(check);
    throw new Error(`Model "${check.model}" is not available for delegation.`);
  } } });
  try {
    await assert.rejects(harness.tool.execute(
      'call-policy', singleParams({ model: 'openai/gpt-5-pro' }), undefined, undefined,
      context(harness.root, { id: 'parent-model', provider: 'zai' }),
    ), /not available for delegation/);
    assert.equal(harness.calls.length, 0);
    assert.deepEqual(checks, [{
      backend: 'pi', model: 'openai/gpt-5-pro', parent: { backend: 'pi', provider: 'zai', model: 'parent-model' },
    }]);
  } finally {
    harness.cleanup();
  }
});

test('single child runs on a nested session with the role scope, a stripped env, and usage', async () => {
  const harness = createHarness({ model: 'role-model', tools: 'read, grep' });
  try {
    const run = harness.tool.execute(
      'tool-1',
      singleParams({ model: 'explicit-model' }),
      undefined,
      undefined,
      context(harness.root, { id: 'parent-model', provider: 'parent-provider' }),
    );
    await waitForPrompts(harness, 1);

    const request = harness.calls[0];
    assert.equal(request.cwd, harness.root);
    assert.equal(request.agentDir, harness.agentDir);
    // An explicit task model wins outright, and it carries no provider of its own.
    assert.equal(request.model, 'explicit-model');
    assert.equal(request.provider, null);
    assert.deepEqual(request.tools, ['read', 'grep']);
    assert.deepEqual(request.appendSystemPrompt, ['You are the explore role.']);
    assert.equal(harness.sessions[0].prompts[0], 'Task: Find the adapter entry point.');

    // The child's env is the parent's, marked as a subagent, re-pointed at the agent dir, and
    // stripped of the parent's interaction bridge.
    const childEnv = harness.childEnvs[0];
    assert.equal(childEnv.CORTEX_PI_SUBAGENT, '1');
    assert.equal(childEnv.PI_CODING_AGENT_DIR, harness.agentDir);
    assert.equal(childEnv.CORTEX_PI_PARENT_MARKER, 'inherited');
    assert.equal(childEnv[PI_INTERACTION_BRIDGE_ENV], undefined);

    harness.sessions[0].finish('child answer', {
      input: 10,
      output: 4,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 17,
      cost: { total: 0.25 },
    });
    const result = await run;
    assert.equal(result.content[0].text, 'child answer');
    assert.deepEqual(result.details.usage, {
      input: 10,
      output: 4,
      cacheRead: 2,
      cacheWrite: 1,
      cost: 0.25,
      contextTokens: 17,
      turns: 1,
    });
    assert.deepEqual(result.details.results[0].usage, result.details.usage);
    assert.equal(harness.sessions[0].disposeCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test('a finished child reports its spend once, named by the provider that answered it', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-usage', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    const child = harness.sessions[0];
    child.emit(assistantEvent(
      'thinking', { input: 100, output: 40, cost: { total: 0.25 } },
      { provider: 'openai-codex', model: 'gpt-5-codex' },
    ));
    child.finish(
      'done', { input: 50, output: 20, cacheRead: 10, cost: { total: 0.5 } },
      { provider: 'openai-codex', model: 'gpt-5-codex' },
    );
    await run;

    assert.deepEqual(harness.usageReports, [{
      provider: 'openai-codex',
      model: 'gpt-5-codex',
      description: 'Inspect code',
      usage: {
        input: 150, output: 60, cacheRead: 10, cacheWrite: 0,
        cost: 0.75, contextTokens: 0, turns: 2,
      },
    }]);
  } finally {
    harness.cleanup();
  }
});

test('every child of a parallel batch files its own spend', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-usage-parallel',
      { parallel: [singleParams(), singleParams({ description: 'Second' })] },
      undefined,
      undefined,
      context(harness.root),
    );
    await waitForPrompts(harness, 2);
    harness.sessions[0].finish('a', { input: 8, cost: { total: 0.25 } }, { provider: 'openai-codex' });
    harness.sessions[1].finish('b', { input: 4, cost: { total: 0.5 } }, { provider: 'openai-codex' });
    await run;

    assert.deepEqual(
      harness.usageReports.map((report) => [report.provider, report.usage.input, report.usage.cost]),
      [['openai-codex', 8, 0.25], ['openai-codex', 4, 0.5]],
    );
  } finally {
    harness.cleanup();
  }
});

test('a child that never reached a provider files nothing', async () => {
  const harness = createHarness();
  harness.failAt.add(0);
  try {
    const result = await harness.tool.execute(
      'tool-usage-failed', singleParams(), undefined, undefined, context(harness.root),
    );
    assert.equal(result.details.results[0].stopReason, 'error');
    assert.deepEqual(harness.usageReports, []);
  } finally {
    harness.cleanup();
  }
});

test('model resolution prefers role frontmatter over inherited parent model', async () => {
  const harness = createHarness({ model: 'role-model' });
  try {
    const run = harness.tool.execute(
      'tool-2', singleParams(), undefined, undefined,
      context(harness.root, { id: 'parent-model', provider: 'parent-provider' }),
    );
    await waitForPrompts(harness, 1);
    assert.equal(harness.calls[0].model, 'role-model');
    assert.equal(harness.calls[0].provider, null);
    harness.sessions[0].finish();
    await run;
  } finally {
    harness.cleanup();
  }
});

test('model resolution inherits parent provider and model when role has no model', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-3', singleParams(), undefined, undefined,
      context(harness.root, { id: 'parent-model', provider: 'parent-provider' }),
    );
    await waitForPrompts(harness, 1);
    assert.equal(harness.calls[0].provider, 'parent-provider');
    assert.equal(harness.calls[0].model, 'parent-model');
    harness.sessions[0].finish();
    await run;
  } finally {
    harness.cleanup();
  }
});

test('a named provider/model:thinking reaches the child session as its three parts', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-3b', singleParams({ model: 'deepseek/deepseek-chat:high' }), undefined, undefined,
      context(harness.root, { id: 'parent-model', provider: 'parent-provider' }),
    );
    await waitForPrompts(harness, 1);
    // Parsed once, by the launcher: the child gets the parts, the thinking level included, and none
    // of the parent's selection is mixed in.
    assert.equal(harness.calls[0].provider, 'deepseek');
    assert.equal(harness.calls[0].model, 'deepseek-chat');
    assert.equal(harness.calls[0].thinking, 'high');
    harness.sessions[0].finish();
    await run;
  } finally {
    harness.cleanup();
  }
});

test('model resolution leaves PI defaults untouched when no source selects a model', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-4', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    assert.equal(harness.calls[0].provider, null);
    assert.equal(harness.calls[0].model, null);
    // No role tools means no allowlist at all: the child keeps PI's own default tool set.
    assert.equal(harness.calls[0].tools, undefined);
    harness.sessions[0].finish();
    await run;
  } finally {
    harness.cleanup();
  }
});

test('later successful retry replaces stale assistant terminal error state', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-5', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    const session = harness.sessions[0];
    session.emit(assistantEvent('failed attempt', {}, {
      stopReason: 'error', errorMessage: 'stale provider error',
    }));
    session.finish('recovered answer');
    const result = await run;
    assert.equal(result.content[0].text, 'recovered answer');
    assert.equal(result.details.results[0].stopReason, 'stop');
    assert.equal(result.details.results[0].errorMessage, undefined);
  } finally {
    harness.cleanup();
  }
});

test('a terminal assistant error becomes a failed Agent result', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-5b', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    harness.sessions[0].finish('partial', {}, {
      stopReason: 'error', errorMessage: 'provider rejected request',
    });
    const result = await run;
    assert.equal(result.details.results[0].stopReason, 'error');
    assert.equal(result.content[0].text, 'Agent failed: provider rejected request');
  } finally {
    harness.cleanup();
  }
});

test('a rejected child run becomes a failed Agent result, not a failed tool call', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute(
      'tool-5c', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    harness.sessions[0].fail(new Error('nested session crashed'));
    const result = await run;
    assert.equal(result.details.results[0].stopReason, 'error');
    assert.equal(result.content[0].text, 'Agent failed: nested session crashed');
    // The session is released even though its run never completed.
    assert.equal(harness.sessions[0].disposeCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test('parallel mode starts eight children concurrently and preserves result order', async () => {
  const harness = createHarness();
  try {
    const parallel = Array.from({ length: MAX_SUBAGENT_TASKS }, (_, index) => ({
      description: `Task ${index}`,
      prompt: `Prompt ${index}`,
      subagent_type: 'explore',
    }));
    const run = harness.tool.execute(
      'tool-6', { parallel }, undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, MAX_SUBAGENT_TASKS);
    // Finish in reverse: the reported order must follow task position, not completion.
    for (let index = harness.sessions.length - 1; index >= 0; index -= 1) {
      harness.sessions[index].finish(`answer ${index}`, { input: 1, output: 2 });
    }
    const result = await run;
    assert.equal(result.details.mode, 'parallel');
    assert.deepEqual(
      result.details.results.map((entry: any) => entry.output),
      Array.from({ length: MAX_SUBAGENT_TASKS }, (_, index) => `answer ${index}`),
    );
    assert.equal(result.details.usage.input, MAX_SUBAGENT_TASKS);
    assert.equal(result.details.usage.output, MAX_SUBAGENT_TASKS * 2);
  } finally {
    harness.cleanup();
  }
});

test('parallel aggregate sums independent child context snapshots', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute('tool-6b', {
      parallel: [
        { description: 'First', prompt: 'One', subagent_type: 'explore' },
        { description: 'Second', prompt: 'Two', subagent_type: 'explore' },
      ],
    }, undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 2);
    harness.sessions[0].finish('one', { totalTokens: 10 });
    harness.sessions[1].finish('two', { totalTokens: 20 });
    const result = await run;
    assert.equal(result.details.results[0].usage.contextTokens, 10);
    assert.equal(result.details.results[1].usage.contextTokens, 20);
    assert.equal(result.details.usage.contextTokens, 30);
  } finally {
    harness.cleanup();
  }
});

test('mode and required-field validation rejects before any session is created', async () => {
  const harness = createHarness();
  const task = singleParams();
  try {
    await assert.rejects(
      harness.tool.execute('tool-6c', {}, undefined, undefined, context(harness.root)),
      /exactly one Agent mode/i,
    );
    await assert.rejects(
      harness.tool.execute(
        'tool-6d', { ...task, parallel: [task] }, undefined, undefined, context(harness.root),
      ),
      /exactly one Agent mode/i,
    );
    for (const key of ['description', 'prompt', 'subagent_type']) {
      await assert.rejects(
        harness.tool.execute(
          `tool-6e-${key}`, singleParams({ [key]: '  ' }),
          undefined, undefined, context(harness.root),
        ),
        new RegExp(`non-empty ${key}`, 'i'),
      );
    }
    assert.equal(harness.calls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('parallel validates every role before creating any session', async () => {
  const harness = createHarness();
  try {
    await assert.rejects(
      harness.tool.execute('tool-6f', {
        parallel: [
          { description: 'Valid', prompt: 'Run', subagent_type: 'explore' },
          { description: 'Invalid', prompt: 'Do not run', subagent_type: 'missing' },
        ],
      }, undefined, undefined, context(harness.root)),
      /Unknown subagent_type "missing"/,
    );
    assert.equal(harness.calls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('a child whose session cannot start is a failed result, and its siblings still run', async () => {
  const harness = createHarness();
  harness.failAt.add(0);
  try {
    const run = harness.tool.execute('tool-6g', {
      parallel: [
        { description: 'Broken', prompt: 'Fail', subagent_type: 'explore' },
        { description: 'Healthy', prompt: 'Finish', subagent_type: 'explore' },
      ],
    }, undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 1);
    let settled = false;
    const observed = run.then(
      (result: any) => ({ result }),
      (error: unknown) => ({ error }),
    ).finally(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    const settledBeforeSibling = settled;

    harness.sessions[0].finish('healthy answer');
    const outcome: any = await observed;
    assert.equal(settledBeforeSibling, false);
    assert.equal('error' in outcome, false);
    assert.equal(outcome.result.details.results[0].stopReason, 'error');
    assert.match(outcome.result.details.results[0].errorMessage, /child session 0 could not start/);
    assert.equal(outcome.result.details.results[1].output, 'healthy answer');
  } finally {
    harness.cleanup();
  }
});

test('a child that never produced a row is still sealed, and the failure is named', async () => {
  // The case the structural inference could never answer: this child emits nothing at all, so
  // there is no last row to close the block on. Without its own end its block would keep spinning
  // until the whole session went idle.
  const harness = createHarness();
  harness.failAt.add(0);
  try {
    const run = harness.tool.execute('tool-6h', {
      parallel: [
        { description: 'Broken', prompt: 'Fail', subagent_type: 'explore' },
        { description: 'Healthy', prompt: 'Finish', subagent_type: 'explore' },
      ],
    }, undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 1);
    harness.sessions[0].finish('healthy answer');
    await run;

    const ends = (throughParentStream(harness.notices) as any[])
      .filter((event) => event.type === 'subagent_end');
    assert.deepEqual(
      new Map(ends.map((event) => [event.parentToolUseId, event.status])),
      new Map([['tool-6h#0', 'failed'], ['tool-6h#1', 'completed']]),
    );
  } finally {
    harness.cleanup();
  }
});

test('parallel and chain reject more than eight tasks', async () => {
  const harness = createHarness();
  const tooMany = Array.from({ length: MAX_SUBAGENT_TASKS + 1 }, (_, index) => ({
    description: `Task ${index}`,
    prompt: `Prompt ${index}`,
    subagent_type: 'explore',
  }));
  try {
    await assert.rejects(
      harness.tool.execute('tool-7a', { parallel: tooMany }, undefined, undefined, context(harness.root)),
      /maximum is 8/i,
    );
    await assert.rejects(
      harness.tool.execute('tool-7b', { chain: tooMany }, undefined, undefined, context(harness.root)),
      /maximum is 8/i,
    );
    assert.equal(harness.calls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('chain mode is sequential and substitutes previous output', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute('tool-8', {
      chain: [
        { description: 'First', prompt: 'Inspect.', subagent_type: 'explore' },
        { description: 'Second', prompt: 'Summarize {previous}', subagent_type: 'explore' },
      ],
    }, undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 1);
    assert.equal(harness.sessions[0].prompts[0], 'Task: Inspect.');
    harness.sessions[0].finish('first result');
    await waitForPrompts(harness, 2);
    assert.equal(harness.sessions[1].prompts[0], 'Task: Summarize first result');
    harness.sessions[1].finish('second result');
    const result = await run;
    assert.equal(result.content[0].text, 'second result');
    assert.equal(result.details.mode, 'chain');
  } finally {
    harness.cleanup();
  }
});

test('chain stops after a terminal assistant error before starting the next task', async () => {
  const harness = createHarness();
  try {
    const run = harness.tool.execute('tool-8c', {
      chain: [
        { description: 'First', prompt: 'Fail.', subagent_type: 'explore' },
        { description: 'Second', prompt: 'Never run {previous}', subagent_type: 'explore' },
      ],
    }, undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 1);
    harness.sessions[0].finish('failed response', {}, {
      stopReason: 'error', errorMessage: 'provider rejected request',
    });
    const result = await run;
    assert.equal(harness.calls.length, 1);
    assert.equal(result.details.results.length, 1);
    assert.equal(result.content[0].text, 'Agent failed: provider rejected request');
  } finally {
    harness.cleanup();
  }
});

test('abort stops the child session and fails the Agent call', async () => {
  const harness = createHarness();
  const controller = new AbortController();
  try {
    const run = harness.tool.execute(
      'tool-9', singleParams(), controller.signal, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    controller.abort();
    await assert.rejects(run, /aborted/i);
    assert.equal(harness.sessions[0].abortCalls, 1);
    assert.equal(harness.sessions[0].disposeCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test('parallel abort propagates to every active child', async () => {
  const harness = createHarness();
  const controller = new AbortController();
  const parallel = Array.from({ length: MAX_SUBAGENT_TASKS }, (_, index) => ({
    description: `Task ${index}`,
    prompt: `Prompt ${index}`,
    subagent_type: 'explore',
  }));
  try {
    const run = harness.tool.execute(
      'tool-10', { parallel }, controller.signal, undefined, context(harness.root),
    );
    await waitForPrompts(harness, MAX_SUBAGENT_TASKS);
    controller.abort();
    await assert.rejects(run, /aborted/i);
    for (const session of harness.sessions) {
      assert.equal(session.abortCalls, 1);
      assert.equal(session.disposeCalls, 1);
    }
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Attribution: the child's stream, carried out to the parent
// ---------------------------------------------------------------------------

test('a PI subagent\'s tool calls and prose reach the parent stream, attributed to that child', async () => {
  // A subagent runs on its own nested session: nothing it emits reaches the parent's stream on its
  // own, and the parent only ever kept `message_end` for itself. These events exist in the parent's
  // transcript at all only because subagent.ts forwards them as notices.
  const harness = createHarness({ model: 'role-model' });
  try {
    const run = harness.tool.execute(
      'tool-parent', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    const session = harness.sessions[0];

    session.emit({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'grep', args: { pattern: 'x' },
    });
    session.emit({
      type: 'tool_execution_end', toolCallId: 'c1', isError: false,
      result: { content: [{ type: 'text', text: 'two hits' }] },
    });
    // A message_end that names its model — that is the only place the subagent's model exists.
    session.finish('child answer', {}, { model: 'child-model' });
    await run;

    const events = throughParentStream(harness.notices) as any[];
    assert.deepEqual(
      events.map((event) => event.type),
      ['tool_use', 'tool_result', 'assistant_text', 'subagent_end'],
    );
    const rows = events.filter((event) => event.type !== 'subagent_end');

    // Every row names the child that produced it. The ref carries the child index because one
    // `agent` call may run up to eight.
    for (const event of rows) {
      assert.equal(event.subagent.parentToolUseId, 'tool-parent#0');
      assert.equal(event.subagent.type, 'explore');
      assert.equal(event.subagent.description, 'Inspect code');
    }
    // Child tool ids are namespaced: two parallel children number their calls independently.
    assert.equal(rows[0].toolUseId, 'tool-parent#0:c1');
    assert.equal(rows[0].name, 'grep');
    assert.deepEqual(rows[0].input, { pattern: 'x' });
    assert.equal(rows[1].content, 'two hits');
    assert.equal(rows[2].text, 'child answer');
    // The model is the one that ANSWERED, read off the child's own message.
    assert.equal(rows[2].subagent.model, 'child-model');
    // Last of all, the child settling — the one event that seals its block. It is a state
    // correction, so it carries a block key and a verdict and nothing else.
    const end = events.at(-1);
    assert.equal(end.parentToolUseId, 'tool-parent#0');
    assert.equal(end.status, 'completed');
    assert.equal(end.subagent, undefined);
  } finally {
    harness.cleanup();
  }
});

test('later chain children report substituted runtime prompts once when they start', async () => {
  const harness = createHarness({ model: 'role-model' });
  try {
    const run = harness.tool.execute(
      'tool-parent',
      { chain: [
        { description: 'first', prompt: 'seed', subagent_type: 'explore' },
        { description: 'second', prompt: 'Use {previous} now', subagent_type: 'explore' },
      ] },
      undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    harness.sessions[0].finish('RESULT');
    await waitForPrompts(harness, 2);
    harness.sessions[1].finish('done');
    await run;

    const events = throughParentStream(harness.notices) as any[];
    const first = events.filter((event) => refOf(event) === 'tool-parent#0');
    const second = events.filter((event) => refOf(event) === 'tool-parent#1');
    assert.equal(
      first.some((event) => event.subagent?.prompt), false,
      'the first prompt was already announced on the parent call',
    );
    assert.equal(second[0].subagent.prompt, 'Use RESULT now');
    assert.equal(second.filter((event) => event.subagent?.prompt).length, 1);
    // Each link of the chain seals as it settles, rather than all of them at the end.
    assert.deepEqual(first.at(-1).type, 'subagent_end');
    assert.deepEqual(second.at(-1).type, 'subagent_end');
  } finally {
    harness.cleanup();
  }
});

test('parallel children keep separate blocks, keyed by task position not completion order', async () => {
  const harness = createHarness({ model: 'role-model' });
  try {
    const run = harness.tool.execute(
      'tool-parent',
      { parallel: [
        { description: 'first', prompt: 'a', subagent_type: 'explore' },
        { description: 'second', prompt: 'b', subagent_type: 'explore' },
      ] },
      undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 2);

    // The second child finishes FIRST — attribution must follow the task position regardless.
    harness.sessions[1].emit({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: {},
    });
    harness.sessions[1].finish('second done');
    harness.sessions[0].finish('first done');
    await run;

    const events = throughParentStream(harness.notices) as any[];
    const byRef = new Map<string, string[]>();
    for (const event of events) {
      const list = byRef.get(refOf(event)) ?? [];
      list.push(event.type);
      byRef.set(refOf(event), list);
    }
    assert.deepEqual([...byRef.keys()].sort(), ['tool-parent#0', 'tool-parent#1']);
    assert.deepEqual(byRef.get('tool-parent#1'), ['tool_use', 'assistant_text', 'subagent_end']);
    assert.deepEqual(byRef.get('tool-parent#0'), ['assistant_text', 'subagent_end']);
    const descriptions = new Map(events.filter((event) => event.subagent).map((event) => (
      [event.subagent.parentToolUseId, event.subagent.description]
    )));
    assert.equal(descriptions.get('tool-parent#0'), 'first');
    assert.equal(descriptions.get('tool-parent#1'), 'second');
  } finally {
    harness.cleanup();
  }
});

test('a session with no event sink still runs the subagent, just without attribution', async () => {
  // The sink is absent outside a Cortex-hosted session. Attribution is a nicety; the subagent
  // itself and its returned output must not depend on the sink existing.
  const harness = createHarness({ model: 'role-model' }, { attributed: false });
  try {
    const run = harness.tool.execute(
      'tool-parent', singleParams(), undefined, undefined, context(harness.root),
    );
    await waitForPrompts(harness, 1);
    harness.sessions[0].emit({
      type: 'tool_execution_start', toolCallId: 'c1', toolName: 'grep', args: {},
    });
    harness.sessions[0].finish('child answer');
    const result = await run;
    assert.match(result.content[0].text, /child answer/);
    assert.equal(harness.notices.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('a clean PI parent runs its children in its own workspace, files copied in, without context files', async () => {
  const workspace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pi-clean-')), 'ws');
  fs.mkdirSync(path.join(workspace, 'inputs'), { recursive: true });
  const harness = createHarness({}, { env: { [PI_CLEAN_WORKSPACE_ENV]: workspace } });
  const given = path.join(harness.root, 'brief.md');
  fs.writeFileSync(given, 'brief');
  try {
    const run = harness.tool.execute('tool-clean', singleParams({ files: [given] }), undefined, undefined, context(workspace));
    await waitForPrompts(harness, 1);
    const request = harness.calls[0];
    assert.equal(request.cwd, workspace);
    assert.equal(request.noContextFiles, true);
    assert.match(request.appendSystemPrompt.at(-1)!, /^## Workspace/);
    assert.equal(fs.readFileSync(path.join(workspace, 'inputs', 'brief.md'), 'utf8'), 'brief');
    harness.sessions[0].finish('child answer');
    const result = await run;
    assert.equal(result.content[0].text, `child answer\n\nWorkspace: ${workspace}`);
    assert.ok(harness.notices.filter(n => n.kind !== 'end').every(n => n.clean === true));
  } finally {
    harness.cleanup();
  }
});

test('a clean PI parent\'s children get the session\'s authorized paths, read when the call is made', async () => {
  const workspace = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pi-allow-')), 'ws');
  fs.mkdirSync(path.join(workspace, 'inputs'), { recursive: true });
  const asked: string[] = [];
  const harness = createHarness({}, {
    env: { [PI_CLEAN_WORKSPACE_ENV]: workspace, CORTEX_SESSION_ID: 'lead-1' },
    deps: { sessionAllowedPaths: async (id) => { asked.push(id); return [{ path: '/srv/orchard', write: false }]; } },
  });
  try {
    const run = harness.tool.execute('tool-allow', singleParams({ allow: [{ path: '/srv/extra' }] }), undefined, undefined, context(workspace));
    await waitForPrompts(harness, 1);
    assert.deepEqual(asked, ['lead-1']);
    assert.equal(harness.sessions[0].prompts[0], [
      '[Authorized Paths]', '- /srv/orchard (read only)', '- /srv/extra (read, write)', '', 'Task: Find the adapter entry point.',
    ].join('\n'));
    assert.equal(harness.childEnvs[0].CORTEX_CLEAN, '1', 'the clean child\'s tools stay clean');
    harness.sessions[0].finish('ok');
    await run;
  } finally {
    harness.cleanup();
  }
});

test('an ordinary PI parent does not look up a session list; its children get only their own allow', async () => {
  const asked: string[] = [];
  const harness = createHarness({}, {
    env: { CORTEX_SESSION_ID: 'plain-1' },
    deps: { sessionAllowedPaths: async (id) => { asked.push(id); return [{ path: '/srv/orchard', write: true }]; } },
  });
  try {
    const run = harness.tool.execute('tool-plain', singleParams(), undefined, undefined, context(harness.root));
    await waitForPrompts(harness, 1);
    assert.deepEqual(asked, []);
    assert.equal(harness.sessions[0].prompts[0], 'Task: Find the adapter entry point.');
    harness.sessions[0].finish('ok');
    await run;
  } finally {
    harness.cleanup();
  }
});

test('a PI task naming a missing file is refused before any child session starts', async () => {
  const harness = createHarness();
  try {
    await assert.rejects(
      harness.tool.execute('tool-x', singleParams({ files: ['/nope/missing.txt'] }), undefined, undefined, context(harness.root)),
      /file not found/,
    );
    assert.equal(harness.calls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('on an account, a child on the session\'s provider keeps the account; one on another provider does not', async () => {
  const home = path.join(os.tmpdir(), 'cortex-home-agent-dir');
  const harness = createHarness({}, { deps: { homeAgentDir: home, account: 'deepseek-work' } });
  try {
    const parent = context(harness.root, { id: 'deepseek-v4', provider: 'deepseek' });
    const same = harness.tool.execute('tool-1', singleParams({ model: 'deepseek-v4-flash' }), undefined, undefined, parent);
    await waitForPrompts(harness, 1);
    assert.equal(harness.calls[0].agentDir, harness.agentDir);
    harness.sessions[0].finish('same', { input: 1, output: 1, cost: { total: 0.01 } }, { provider: 'deepseek', model: 'deepseek-v4-flash' });
    await same;
    assert.equal(harness.usageReports[0].connection, 'deepseek-work');

    const other = harness.tool.execute('tool-2', singleParams({ model: 'openai-codex/gpt-5' }), undefined, undefined, parent);
    await waitForPrompts(harness, 2);
    assert.equal(harness.calls[1].agentDir, home);
    harness.sessions[1].finish('other', { input: 1, output: 1, cost: { total: 0.01 } }, { provider: 'openai-codex', model: 'gpt-5' });
    await other;
    assert.equal(harness.usageReports[1].connection, undefined);
  } finally {
    harness.cleanup();
  }
});

test('parallel and chain tasks reuse the single-mode fields without repeating their descriptions', () => {
  const harness = createHarness();
  try {
    const { properties } = harness.tool.parameters;
    for (const mode of ['parallel', 'chain']) {
      for (const [field, schema] of Object.entries(properties[mode].items.properties)) {
        assert.equal((schema as { description?: string }).description, undefined, `${mode}.${field}`);
      }
    }
    assert.match(properties.subagent_type.description, /^Role name/);
  } finally {
    harness.cleanup();
  }
});
