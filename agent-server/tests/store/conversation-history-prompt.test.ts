import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STORE_DIR } from '../../src/core/paths.js';
import { ConversationHistoryRepo } from '../../src/store/conversation-history-repo.js';

const HISTORY_DIR = path.join(STORE_DIR, 'prompt-lookup-tests');

async function freshRepo(): Promise<ConversationHistoryRepo> {
  await fs.mkdir(HISTORY_DIR, { recursive: true });
  return new ConversationHistoryRepo(HISTORY_DIR);
}

async function lineAt(sid: string, at: { offset: number; bytes: number }): Promise<string> {
  const raw = await fs.readFile(path.join(HISTORY_DIR, `${sid}.jsonl`));
  return raw.subarray(at.offset, at.offset + at.bytes).toString('utf8');
}

test('the transcript model keeps where each prompt line sits, not the prompt itself', async () => {
  const repo = await freshRepo();
  const sid = 'prompt-spans';
  await repo.appendUser(sid, { text: 'first' });
  await repo.appendUserPrompt(sid, { agentMessage: '[ctx]\nfirst' });
  await repo.appendAssistant(sid, { text: 'ok' });
  await repo.appendUser(sid, { text: 'second', agentMessage: '[ctx]\nsecond inline' });
  await repo.appendUser(sid, { text: 'third, no DEBUG' });

  const model = await repo.getHistory(sid, { includeToolDebug: false });
  const [first, , second, third] = model!.events;
  assert.equal(first.debug?.agentMessage, undefined);
  assert.equal(second.debug?.agentMessage, undefined);
  assert.equal(third.debug, undefined);
  assert.equal(JSON.parse(await lineAt(sid, first.debug!.promptAt!)).type, 'debug-user-prompt');
  assert.equal(JSON.parse(await lineAt(sid, second.debug!.promptAt!)).text, 'second');

  const full = await repo.getHistory(sid);
  assert.equal(full!.events[0].debug?.agentMessage, '[ctx]\nfirst', 'a DEBUG read still inlines it');
  assert.equal(full!.events[0].debug?.promptAt, undefined);
});

test('a prompt is read back by turn; a turn without one, or past the end, has none', async () => {
  const repo = await freshRepo();
  const sid = 'prompt-lookup';
  await repo.appendUser(sid, { text: 'first' });
  await repo.appendUserPrompt(sid, { agentMessage: 'stale' });
  await repo.appendUserPrompt(sid, { agentMessage: '[ctx]\nfirst' });
  await repo.appendUser(sid, { text: 'second', agentMessage: '[ctx]\nsecond inline' });
  await repo.appendUser(sid, { text: 'third' });

  assert.deepEqual(await repo.getPromptDebugDetails(sid, 0), { agentMessage: '[ctx]\nfirst' }, 'the last prompt line wins');
  assert.deepEqual(await repo.getPromptDebugDetails(sid, 1), { agentMessage: '[ctx]\nsecond inline' });
  assert.equal(await repo.getPromptDebugDetails(sid, 2), null);
  assert.equal(await repo.getPromptDebugDetails(sid, 3), null);
  assert.equal(await repo.getPromptDebugDetails('prompt-absent', 0), null);
});

test('a file rewritten under a warm model falls back to scanning for the prompt', async () => {
  const repo = await freshRepo();
  const sid = 'prompt-moved';
  await repo.appendUser(sid, { text: 'first' });
  await repo.appendUserPrompt(sid, { agentMessage: 'prompt one' });
  await repo.appendUser(sid, { text: 'second' });
  await repo.appendUserPrompt(sid, { agentMessage: 'prompt two' });
  const file = path.join(HISTORY_DIR, `${sid}.jsonl`);
  // A trailing blank line moved to the front: same size, so the warm model is reused, but every
  // line now starts one byte later than the model recorded.
  await fs.appendFile(file, '\n');
  assert.deepEqual(await repo.getPromptDebugDetails(sid, 1), { agentMessage: 'prompt two' });
  const raw = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, '\n' + raw.slice(0, -1));

  assert.deepEqual(await repo.getPromptDebugDetails(sid, 1), { agentMessage: 'prompt two' });
  assert.deepEqual(await repo.getPromptDebugDetails(sid, 0), { agentMessage: 'prompt one' });
});

test('after a rewind the prompts of the kept turns still resolve', async () => {
  const repo = await freshRepo();
  const sid = 'prompt-rewind';
  for (const n of [0, 1, 2]) {
    await repo.appendUser(sid, { text: `turn ${n}` });
    await repo.appendUserPrompt(sid, { agentMessage: `prompt ${n}` });
  }
  assert.deepEqual(await repo.getPromptDebugDetails(sid, 2), { agentMessage: 'prompt 2' });
  await repo.truncateFromTurn(sid, 1);
  await repo.appendUser(sid, { text: 'turn 1 again' });
  await repo.appendUserPrompt(sid, { agentMessage: 'prompt 1 again' });

  assert.deepEqual(await repo.getPromptDebugDetails(sid, 0), { agentMessage: 'prompt 0' });
  assert.deepEqual(await repo.getPromptDebugDetails(sid, 1), { agentMessage: 'prompt 1 again' });
  assert.equal(await repo.getPromptDebugDetails(sid, 2), null);
});
