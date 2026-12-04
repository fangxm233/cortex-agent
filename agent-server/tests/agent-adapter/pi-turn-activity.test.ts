import { test } from 'vitest';
import assert from 'node:assert/strict';
import { TurnActivity } from '../../src/agent-adapter/pi/turn-activity.js';

test('a turn with no events yet says so', () => {
  assert.equal(new TurnActivity().describe(), 'no events, no tool running');
});

test('the summary names the last event type and how many tools are still running', () => {
  const activity = new TurnActivity();
  activity.observe({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash' });
  activity.observe({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'mcp__acme__deploy' });
  activity.observe({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'bash' });
  activity.observe({ type: 'tool_execution_update', toolCallId: 'b', toolName: 'mcp__acme__deploy' });

  assert.equal(activity.describe(), 'last event tool_execution_update, 1 tool running');
  assert.deepEqual(activity.runningTools(), ['mcp__acme__deploy']);
});

test('reset forgets the previous turn', () => {
  const activity = new TurnActivity();
  activity.observe({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash' });
  activity.reset();
  assert.equal(activity.describe(), 'no events, no tool running');
  assert.deepEqual(activity.runningTools(), []);
});
