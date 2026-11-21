import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { CONFIG_DIR } from '../src/core/paths.js';
import { createWorkspace } from '../src/core/workspace.js';
import { resolveInvocation } from '../src/core/agents/subagent/schema.js';
import { childPrompt, prepareCleanTasks } from '../src/core/agents/subagent/workspace.js';
import { runPiChild } from '../src/agent-adapter/pi/child-runner.js';
import { emptyUsage } from '../src/core/agents/subagent/usage.js';
import type { SubagentResult, SubagentTask } from '../src/core/agents/subagent/types.js';

const runSubagent = vi.hoisted(() => vi.fn());
vi.mock('../src/domain/agents/subagent/runner.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runSubagent,
}));
const { startDaemonSubagentRun } = await import('../src/domain/agents/subagent/service.js');
const { _test: runnerTest } = await import('../src/domain/agents/subagent/runner.js');
const { _resetSubagentRuns, waitForSubagentRun } = await import('../src/domain/agents/subagent/registry.js');

function task(overrides: Partial<SubagentTask> = {}): SubagentTask {
  return { description: 'd', prompt: 'p', subagent_type: 'general-purpose', ...overrides };
}

function ok(): SubagentResult {
  return { description: 'd', prompt: 'p', subagentType: 'general-purpose', output: 'done', usage: emptyUsage() };
}

beforeEach(() => {
  runSubagent.mockReset();
  _resetSubagentRuns();
  const dir = path.join(CONFIG_DIR, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'general-purpose.md'), '---\nname: general-purpose\ndescription: d\n---\nbody');
});
afterEach(() => { _resetSubagentRuns(); });

const SESSION_LIST = [{ path: '/srv/orchard', write: false }, { device: 'atlas', path: '/data/nimbus', write: true }];

test('the schema accepts allow on any task and rejects malformed entries', () => {
  assert.doesNotThrow(() => resolveInvocation(task({ allow: [{ path: '/a' }, { path: '/b', device: 'atlas', write: false }] })));
  assert.doesNotThrow(() => resolveInvocation({ chain: [task({ allow: [{ path: '/a' }] }), task()] }));
  assert.throws(() => resolveInvocation({ ...task(), allow: '/a' }), /allow must be a list/);
  assert.throws(() => resolveInvocation({ parallel: [{ ...task(), allow: [{ path: '' }] }] }), /allow must be a list/);
  assert.throws(() => resolveInvocation({ ...task(), allow: [{ path: '/a', write: 'yes' }] }), /allow must be a list/);
  assert.throws(() => resolveInvocation({ ...task(), allow: [{ path: '/a', device: '' }] }), /allow must be a list/);
});

test('allow grants write unless withheld and makes a server path absolute; device paths stay as given', () => {
  const prepared = prepareCleanTasks({ mode: 'single', tasks: [task({
    allow: [{ path: 'reports' }, { path: '~/notes', write: false }, { path: '~/x', device: 'atlas' }],
  })] }, { cwd: '/srv/work', parentWorkspace: null });
  assert.deepEqual(prepared.tasks[0].allow, [
    { path: '/srv/work/reports', write: true },
    { path: path.join(os.homedir(), 'notes'), write: false },
    { device: 'atlas', path: '~/x', write: true },
  ]);
  assert.equal(prepared.tasks[0].clean, undefined, 'allow alone does not make a child clean');
});

test('children of a clean session inherit its list first; a path it already names keeps its access', () => {
  const prepared = prepareCleanTasks({ mode: 'parallel', tasks: [
    task({ allow: [{ path: '/srv/orchard' }, { path: '/srv/extra' }] }),
    task(),
  ] }, { cwd: '/', parentWorkspace: '/ws/lead', parentAllowed: SESSION_LIST });
  assert.deepEqual(prepared.tasks[0].allow, [...SESSION_LIST, { path: '/srv/extra', write: true }]);
  assert.deepEqual(prepared.tasks[1].allow, SESSION_LIST);

  const ordinary = prepareCleanTasks({ mode: 'single', tasks: [task()] }, { cwd: '/', parentWorkspace: null, parentAllowed: SESSION_LIST });
  assert.equal('allow' in ordinary.tasks[0], false, 'only a clean parent hands its list down');
});

test('the child prompt carries the [Authorized Paths] block before the task, and nothing without a list', () => {
  assert.equal(childPrompt(task()), 'Task: p');
  assert.equal(childPrompt(task({ allow: SESSION_LIST })), [
    '[Authorized Paths]',
    '- /srv/orchard (read only)',
    '- atlas:/data/nimbus (read, write; on device atlas, use the remote_* tools)',
    '',
    'Task: p',
  ].join('\n'));
});

test('the daemon hands a clean session\'s list to its children, and a Claude child sees it first', async () => {
  runSubagent.mockImplementation(async () => ok());
  const view = startDaemonSubagentRun({
    params: task({ allow: [{ path: '/srv/extra', write: false }] }), background: false, cwd: '/tmp',
    parent: { backend: 'claude', channel: 'web:1', env: process.env }, sessionId: 's1',
    parentWorkspace: createWorkspace('allow-lead'), parentAllowed: SESSION_LIST,
  });
  await waitForSubagentRun(view.id, 5000);
  const request = runSubagent.mock.calls[0][0];
  assert.deepEqual(request.task.allow, [...SESSION_LIST, { path: '/srv/extra', write: false }]);

  const config = { model: 'm', backend: 'claude', connection: 'subscription', provider: null, thinking: null } as any;
  const built = runnerTest.claudeChildRequest({ ...request, role: { systemPrompt: 'ROLE', tools: null } }, config);
  assert.ok(built.prompt.text.startsWith('[Authorized Paths]\n- /srv/orchard (read only)'));
  assert.ok(built.prompt.text.endsWith('Task: p'));
});

test('a PI child is prompted with its authorized paths', async () => {
  const prompts: string[] = [];
  await runPiChild({
    task: task({ allow: [{ path: '/srv/orchard', write: true }] }), role: { name: 'r', systemPrompt: 'ROLE', tools: null } as any,
    cwd: '/tmp/work', agentDir: '/srv/pi', parentEnv: {}, childExtensions: () => [],
    createSession: async () => ({
      session: { prompt: async (text: string) => { prompts.push(text); }, subscribe: () => () => {}, abort: async () => {} },
      dispose: () => {},
    }) as any,
  });
  assert.deepEqual(prompts, ['[Authorized Paths]\n- /srv/orchard (read, write)\n\nTask: p']);
});
