import { afterEach, describe, test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { QUOTA_STOP_FILE } from '../../src/core/paths.js';
import { cachePrefixIdentity } from '../../src/agent-adapter/claude/cache-touch.js';
import { quotaStopHookCommand } from '../../src/agent-adapter/claude/hooks-builder.js';
import { claudeProcessLaunch, launchFromSpec } from '../../src/agent-adapter/claude/session-options.js';
import { engineSpecFixture } from '../engine-spec-fixture.js';

afterEach(() => rmSync(QUOTA_STOP_FILE, { force: true }));

function settingsOf(args: string[]): any {
  return JSON.parse(args[args.indexOf('--settings') + 1]);
}

function quotaHooks(args: string[]): string[] {
  const groups = settingsOf(args).hooks.PostToolUse ?? [];
  return groups.flatMap((group: any) => group.hooks.map((hook: any) => hook.command))
    .filter((command: string) => command.includes('quota-stop.mjs'));
}

describe('spawn', () => {
  test('every Cortex Claude process carries the hook and names its account', () => {
    const { args, env } = claudeProcessLaunch(launchFromSpec(engineSpecFixture({ connection: 'school' })));
    assert.deepEqual(quotaHooks(args), [quotaStopHookCommand()]);
    assert.equal(env.CORTEX_QUOTA_ROUTE, 'school');
  });

  test('a session without ambient hooks still carries the quota hook', () => {
    const { args } = claudeProcessLaunch(launchFromSpec(engineSpecFixture({ connection: 'subscription', disableHooks: true })));
    assert.deepEqual(settingsOf(args).hooks, { PostToolUse: [{ hooks: [{ type: 'command', command: quotaStopHookCommand() }] }] });
  });

  test('a pinned trial process gets neither the hook nor the account variable', () => {
    const spec = engineSpecFixture({ connection: 'subscription', pinnedEnv: { PATH: process.env.PATH, CORTEX_QUOTA_ROUTE: 'x' } });
    const { args, env } = claudeProcessLaunch(launchFromSpec(spec));
    assert.deepEqual(quotaHooks(args), []);
    assert.equal(env.CORTEX_QUOTA_ROUTE, 'x', 'the trial environment is kept as given');
  });

  test('attaching the hook leaves the cache prefix identity of the spec unchanged', () => {
    const spec = engineSpecFixture({ connection: 'subscription', model: 'claude-x', env: { ANTHROPIC_API_KEY: 'k' } });
    const before = cachePrefixIdentity(spec);
    const snapshot = JSON.stringify(spec);
    const { args } = claudeProcessLaunch(launchFromSpec(spec));
    assert.equal(quotaHooks(args).length, 1);
    assert.equal(JSON.stringify(spec), snapshot, 'the spec itself is not touched');
    assert.equal(cachePrefixIdentity(spec), before);
    assert.equal(cachePrefixIdentity(JSON.parse(snapshot)), before);
  });
});

describe('hook script', () => {
  const RESET = Math.floor(Date.now() / 1000) + 3600;

  function writeState(state: unknown): void {
    mkdirSync(path.dirname(QUOTA_STOP_FILE), { recursive: true });
    writeFileSync(QUOTA_STOP_FILE, JSON.stringify(state));
  }

  function runHook(env: Record<string, string>, input: unknown = { session_id: 'backend-1', tool_name: 'Bash' }) {
    const result = spawnSync('sh', ['-c', quotaStopHookCommand('linux')], {
      input: JSON.stringify(input), encoding: 'utf8',
      env: { PATH: process.env.PATH, CORTEX_QUOTA_ROUTE: 'subscription', CORTEX_SESSION_ID: 'track-1', ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  }

  const stopped = (resetsAt = RESET, exempt: string[] = []) => ({
    routes: { subscription: { provider: 'anthropic', window: 'five_hour', utilization: 0.97, threshold: 0.97, resetsAt } },
    exempt,
  });

  test('no state file: the shell test exits before node starts', () => {
    assert.equal(runHook({}), null);
  });

  test('a stopped account ends the turn after the tool', () => {
    writeState(stopped());
    const output = runHook({});
    assert.equal(output.continue, false);
    assert.match(output.stopReason, /subscription five-hour window at 97%/);
  });

  test('another account, a person\'s session, or a reset within a minute is left alone', () => {
    writeState(stopped());
    assert.equal(runHook({ CORTEX_QUOTA_ROUTE: 'school' }), null);
    writeState(stopped(RESET, ['track-1']));
    assert.equal(runHook({}), null);
    writeState(stopped(RESET, ['backend-1']));
    assert.equal(runHook({ CORTEX_SESSION_ID: 'other' }), null);
    writeState(stopped(Math.floor(Date.now() / 1000) + 30));
    assert.equal(runHook({}), null);
  });

  test('an unreadable state file never stops a turn', () => {
    writeState('not json');
    writeFileSync(QUOTA_STOP_FILE, '{broken');
    assert.equal(runHook({}), null);
  });
});
