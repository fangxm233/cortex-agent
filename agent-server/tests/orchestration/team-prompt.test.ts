import { afterEach, beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import { resetSettingsForTests } from '../../src/core/settings.js';
import { composeUserPrompt, TEAM_BLOCK_VERSION, WORKER_BLOCK_VERSION } from '../../src/domain/runs/prompt.js';
import { resolveConversationTeam } from '../../src/orchestration/conversation-request.js';
import type { WorkerView } from '../../src/orchestration/team-state.js';

function view(name: string, extra: Partial<WorkerView> = {}): WorkerView {
  return {
    name, sessionId: `s-${name}`, channel: `web:s-${name}`, status: 'idle', waitingOn: [], waitpoints: 0, monitors: 0, brief: 'Fix the flaky test',
    lastReport: { status: 'completed', text: 'done', at: 0 }, userTouched: false, inactive: false,
    ...extra,
  };
}

const SESSIONS: Record<string, any> = {
  lead: { sessionId: 'lead', label: 'Release prep', teamLeadId: null },
  worker: { sessionId: 'worker', label: 'alpha', teamLeadId: 'lead', workerName: 'alpha' },
  plain: { sessionId: 'plain', label: null, teamLeadId: null },
};
const getSession = async (id: string) => SESSIONS[id] ?? null;

beforeEach(() => { process.env.CORTEX_TEAM_ENABLED = '1'; resetSettingsForTests(); });
afterEach(() => { delete process.env.CORTEX_TEAM_ENABLED; resetSettingsForTests(); });

test('a lead gets the [Team] roster only while it has active workers', async () => {
  const markWorkerBlock = async () => {};
  const none = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, { describeTeam: async () => [], takeUnread: async () => '' });
  assert.deepEqual(none, { team: null, worker: null });
  const inactiveOnly = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [view('old', { inactive: true })], takeUnread: async () => '',
  });
  assert.equal(inactiveOnly.team, null);

  const withWorkers = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [
      view('alpha', { status: 'waiting', waitingOn: ['req-1'], userTouched: true }),
      view('old', { inactive: true }),
      view('older', { inactive: true }),
    ],
    now: () => 120_000,
  });
  assert.deepEqual(withWorkers.team!.roster, [
    '- alpha · waiting(req-1) · last report 2m ago · user talked to it directly — Fix the flaky test',
    '- 2 inactive (idle over 3h): worker_list names them, worker_send still reaches them',
  ]);
  const prompt = composeUserPrompt({}, 'hello', withWorkers);
  assert.match(prompt, /^\[Team\] You lead these workers/);
  assert.match(prompt, /end your turn/);
  assert.match(prompt, /worker_send/);
  assert.match(prompt, /questions and plans needing approval in their reports: answer or approve them yourself with worker_send/);
  assert.match(prompt, /cortex_ask_user only when you are unsure/);
  assert.ok(!prompt.includes('worker_answer'));
  assert.match(prompt, /hello$/);
});

test('unread routine updates close the [Team] block, and are taken once per turn', async () => {
  const digest = '[Unread routine updates]\nalpha:\n- 09:05 Download at 40%';
  const taken: string[] = [];
  const takeUnread = async (id: string) => { taken.push(id); return taken.length === 1 ? digest : ''; };
  const first = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [view('alpha')], takeUnread, now: () => 0,
  });
  const prompt = composeUserPrompt({}, 'hello', first);
  assert.match(prompt, /a worker's other replies do not, and appear under \[Unread routine updates\]/);
  assert.ok(prompt.includes(`Do not run repeated review loops on a worker's output.\n\n${digest}\n\nhello`));
  const second = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [view('alpha')], takeUnread, now: () => 0,
  });
  assert.equal(second.team!.unread, undefined);
  assert.deepEqual(taken, ['lead', 'lead']);

  const noWorkersWithNews = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [], takeUnread: async () => digest,
  });
  assert.deepEqual(noWorkersWithNews.team, { roster: [], unread: digest }, 'unread news still reaches a lead with no active workers');
  assert.match(composeUserPrompt({}, 'x', noWorkersWithNews), /- \(no active workers\)/);
  const inactiveWithNews = await resolveConversationTeam(SESSIONS.lead, { teamLead: true }, {
    describeTeam: async () => [view('old', { inactive: true })], takeUnread: async () => digest,
  });
  assert.deepEqual(inactiveWithNews.team!.roster, ['- 1 inactive (idle over 3h): worker_list names them, worker_send still reaches them']);
});

test('a lead gets the [Team] rules once, then only a changed roster, and the rules again once the marker is cleared', async () => {
  let lead: any = { ...SESSIONS.lead, workerBlockFor: null };
  const markWorkerBlock = async (_id: string, value: string) => { lead = { ...lead, workerBlockFor: value }; };
  let workers = [view('alpha', { lastReport: { status: 'completed', text: 'done', at: 1_000 } })];
  let now = 60_000;
  const deps = { describeTeam: async () => workers, takeUnread: async () => '', markWorkerBlock, now: () => now };

  const first = await resolveConversationTeam(lead, { teamLead: true }, deps);
  assert.match(composeUserPrompt({}, 'hi', first), /^\[Team\] You lead these workers[\s\S]*Rules:/);
  assert.ok(lead.workerBlockFor.startsWith(`${TEAM_BLOCK_VERSION}#`));

  // A minute later nothing changed but the report's age: nothing is sent.
  now = 120_000;
  assert.deepEqual(await resolveConversationTeam(lead, { teamLead: true }, deps), { team: null, worker: null });
  assert.equal(composeUserPrompt({}, 'hi', await resolveConversationTeam(lead, { teamLead: true }, deps)), 'hi');

  // A new report changes the roster: the roster goes out, without the rules.
  workers = [view('alpha', { lastReport: { status: 'completed', text: 'more', at: 100_000 } })];
  const changed = await resolveConversationTeam(lead, { teamLead: true }, deps);
  const changedPrompt = composeUserPrompt({}, 'hi', changed);
  assert.match(changedPrompt, /^\[Team\] Your workers now/);
  assert.match(changedPrompt, /- alpha · idle · last report 20s ago/);
  assert.ok(!changedPrompt.includes('Rules:'));

  // Unread news alone goes out by itself.
  const digest = '[Unread routine updates]\nalpha:\n- 09:05 Download at 40%';
  const news = await resolveConversationTeam(lead, { teamLead: true }, { ...deps, takeUnread: async () => digest });
  assert.equal(composeUserPrompt({}, 'hi', news), `${digest}\n\nhi`);

  // Workers all going inactive is a roster change too.
  workers = [view('alpha', { inactive: true })];
  assert.match(composeUserPrompt({}, 'hi', await resolveConversationTeam(lead, { teamLead: true }, deps)), /1 inactive/);

  // Compaction clears the marker: the rules come back.
  workers = [view('alpha')];
  lead = { ...lead, workerBlockFor: null };
  assert.match(composeUserPrompt({}, 'hi', await resolveConversationTeam(lead, { teamLead: true }, deps)), /Rules:/);
  // So does an older rules version, and a fresh backend conversation.
  lead = { ...lead, workerBlockFor: 'lead-rules-0#abc' };
  assert.match(composeUserPrompt({}, 'hi', await resolveConversationTeam(lead, { teamLead: true }, deps)), /Rules:/);
  assert.match(composeUserPrompt({}, 'hi', await resolveConversationTeam(lead, { teamLead: true, isFreshSession: true }, deps)), /Rules:/);
});

test('a worker gets the [Worker] block on its first turn and whenever its history lacks the current rules', async () => {
  const marked: Array<[string, string]> = [];
  const markWorkerBlock = async (id: string, version: string) => { marked.push([id, version]); };
  const first = await resolveConversationTeam(SESSIONS.worker, { isFreshSession: true }, { getSession, markWorkerBlock });
  assert.deepEqual(first, { team: null, worker: { name: 'alpha', lead: 'Release prep' } });
  assert.deepEqual(marked, [['worker', WORKER_BLOCK_VERSION]]);
  const prompt = composeUserPrompt({}, 'task', first);
  assert.match(prompt, /^\[Worker\] You are worker "alpha" of the lead session "Release prep"/);
  assert.match(prompt, /Reach the lead with report_to_lead/);
  assert.match(prompt, /Your final reply stays in your own chat/);
  assert.match(prompt, /no ask-user or plan-approval tool/);
  assert.match(prompt, /cannot create workers/);

  const current = { ...SESSIONS.worker, workerBlockFor: WORKER_BLOCK_VERSION };
  assert.deepEqual(await resolveConversationTeam(current, { isFreshSession: false }, { getSession, markWorkerBlock }), { team: null, worker: null });
  const older = { ...SESSIONS.worker, workerBlockFor: null };
  assert.deepEqual((await resolveConversationTeam(older, { isFreshSession: false }, { getSession, markWorkerBlock })).worker,
    { name: 'alpha', lead: 'Release prep' }, 'a worker from before these rules, or after compaction, gets them once');
  assert.equal(marked.length, 2);
  assert.deepEqual(await resolveConversationTeam(SESSIONS.plain, { isFreshSession: true }, { getSession, markWorkerBlock }), { team: null, worker: null });
});

test('with team mode off nothing is injected for a worker', async () => {
  process.env.CORTEX_TEAM_ENABLED = '0';
  resetSettingsForTests();
  assert.deepEqual(await resolveConversationTeam(SESSIONS.worker, { isFreshSession: true }, { getSession, markWorkerBlock: async () => {} }), { team: null, worker: null });
  assert.equal(composeUserPrompt({}, 'plain', { team: null, worker: null }), 'plain');
});
