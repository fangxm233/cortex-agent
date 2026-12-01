import { afterEach, expect, test } from 'vitest';
import { runRegistry } from '../src/core/run-registry.js';
import { parentQuotaPurpose } from '../src/domain/agents/subagent/runner.js';

const ids: string[] = [];

function live(executionId: string, trackSessionId: string, quotaPurpose: 'human' | 'automatic', subagent = false) {
  ids.push(executionId);
  runRegistry.register({
    channel: `web:${trackSessionId}`, executionId, kind: null, kill: () => true, backend: 'claude',
    trackSessionId, quotaPurpose, ...(subagent ? { subagent: true } : {}),
  } as never);
}

afterEach(() => { for (const id of ids.splice(0)) runRegistry.remove(id); });

test('a child of a person\'s turn spends as that person, a child of automatic work as automatic', () => {
  live('exec-human', 'session-human', 'human');
  live('exec-auto', 'session-auto', 'automatic');
  expect(parentQuotaPurpose('session-human')).toBe('human');
  expect(parentQuotaPurpose('session-auto')).toBe('automatic');
  expect(parentQuotaPurpose('session-gone')).toBe('automatic');
  expect(parentQuotaPurpose(null)).toBe('automatic');
});

test('another child running for the session does not make it a person\'s turn', () => {
  live('exec-child', 'session-x', 'human', true);
  expect(parentQuotaPurpose('session-x')).toBe('automatic');
});
