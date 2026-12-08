import { beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';

vi.mock('@domain/agents/index.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  getDefaultAgent: () => 'main',
}));
vi.mock('@domain/agents/environments/index.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  resolveEnvironmentByName: () => ({
    directive: null, systemPrompt: null, promptTemplate: '{{input}}',
    claudeAgent: null, outputStyle: null, tools: null, pluginDirs: null,
  }),
}));

import { prepareConversationRequest } from '../../src/orchestration/conversation-request.js';
import { sessionStore, type Session } from '../../src/store/session-registry-repo.js';
import { conversationHistory } from '../../src/store/conversation-history-repo.js';
import { seedSelections } from './selection-fixture.js';

beforeAll(seedSelections);

async function register(sessionId: string, label: string): Promise<Session> {
  await sessionStore.registerSession({
    sessionId, channel: `web:${sessionId}`, backend: 'claude', kind: 'local', projectId: 'general', label,
  });
  return (await sessionStore.getById(sessionId))!;
}

async function prepare(session: Session, userMessage: string, authoredBy?: 'human' | 'automatic') {
  let echoed = '';
  const prepared = await prepareConversationRequest({
    ids: { sessionId: session.sessionId, backendSessionId: 'resumed', projectId: 'general' },
    channel: session.channel, session, userMessage, authoredBy, onPromptBuilt: (prompt) => { echoed = prompt; },
  });
  return { text: prepared.request.prompt.text, echoed };
}

test('a turn linking a session opens with its snapshot; the message itself follows as typed', async () => {
  const referenced = await register('ref-src-1', 'Earlier plan');
  await conversationHistory.appendUser(referenced.sessionId, { text: 'plan the migration' });
  await conversationHistory.appendAssistant(referenced.sessionId, { text: 'Migrate table A first.' });
  const current = await register('ref-cur-1', 'Now');
  const message = `Continue this\n\n[Earlier plan](cortex://session/${referenced.sessionId})`;

  const { text, echoed } = await prepare(current, message, 'human');
  assert.ok(text.startsWith('[Referenced sessions]'), text);
  assert.ok(text.includes('## Turn 1 · assistant\nMigrate table A first.'));
  assert.ok(text.endsWith(`[/Referenced sessions]\n\n${message}`), 'the user message closes the prompt unchanged');
  assert.equal(echoed, text, 'the DEBUG echo is the expanded prompt');
});

test('a turn without links, or linking only itself, gets no block', async () => {
  const current = await register('ref-cur-2', 'Solo');
  assert.ok(!(await prepare(current, 'plain', 'human')).text.includes('[Referenced sessions]'));
  const self = `[me](cortex://session/${current.sessionId})`;
  assert.ok(!(await prepare(current, self, 'human')).text.includes('[Referenced sessions]'));
});

test('a turn Cortex wrote keeps its links as plain text', async () => {
  const referenced = await register('ref-src-3', 'Worker notes');
  await conversationHistory.appendUser(referenced.sessionId, { text: 'notes' });
  const lead = await register('ref-cur-3', 'Lead');
  const report = `Done; details in [Worker notes](cortex://session/${referenced.sessionId})`;
  for (const authoredBy of ['automatic', undefined] as const) {
    const { text } = await prepare(lead, report, authoredBy);
    assert.ok(!text.includes('[Referenced sessions]'), String(authoredBy));
    assert.ok(text.endsWith(report));
  }
});
