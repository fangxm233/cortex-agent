import { beforeEach, test } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventBus } from '../../src/events/event-bus.js';
import {
  deliverWorkerReport, flushTeamOutbox, installTeamDelivery, onWorkerTurnCompleted, REPORT_MAX_CHARS,
  type TeamDeliveryDeps,
} from '../../src/orchestration/team-delivery.js';
import {
  _resetTeamState, describeTeam, noteTurnReported, takeTurnReported, type WorkerView,
} from '../../src/orchestration/team-state.js';
import { formatUnreadDigest, inboxLine, UNREAD_DIGEST_HEADER } from '../../src/orchestration/team-inbox.js';
import { TeamOutboxRepo } from '../../src/store/team-outbox-repo.js';
import { TeamInboxRepo } from '../../src/store/team-inbox-repo.js';

const LEAD = { sessionId: 'lead', channel: 'web:lead', origin: 'direct' };
const WORKER = { sessionId: 'worker', channel: 'web:worker', origin: 'direct', teamLeadId: 'lead', workerName: 'alpha' };

function view(extra: Partial<WorkerView> = {}): WorkerView {
  return {
    name: 'alpha', sessionId: 'worker', channel: 'web:worker', status: 'idle', waitingOn: [], waitpoints: 0, monitors: 0, brief: null,
    lastReport: null, userTouched: false, inactive: false, ...extra,
  };
}

let outboxSeq = 0;

function deps(opts: { enabled?: boolean; lead?: boolean; outbox?: TeamOutboxRepo } = {}) {
  const delivered: Array<{ channel: string; text: string; origin: string; deliveryId?: string }> = [];
  const sessions = new Map<string, any>([['worker', WORKER], ...(opts.lead === false ? [] : [['lead', LEAD]] as any)]);
  /** Busy count, as the tracker keeps it; `idleAt` records each 1→0 transition (the daemon's cue). */
  const busy = { count: 0, idleAt: [] as number[] };
  /** When true, delivery is refused the way the runner refuses under a rebuild hold. */
  const hold = { on: false };
  const progress: Array<{ lead: string; text: string; worker: { name: string; sessionId: string }; ts: string }> = [];
  /** Whether a backgrounded agent outlives the worker's turn; what each `describe` was given. */
  const background = { on: false, described: [] as Array<boolean | undefined> };
  /** Whether an open waitpoint or monitor will wake the worker again. */
  const external = { on: false };
  const inbox = new TeamInboxRepo(path.join(process.env.CORTEX_HOME!, 'data', `team-inbox-${++outboxSeq}.json`));
  let retries = 0;
  const d: TeamDeliveryDeps = {
    enabled: () => opts.enabled ?? true,
    getSession: async (id) => sessions.get(id) ?? null,
    deliver: async (o) => {
      if (hold.on) {
        if (o.onRebuildHold) await o.onRebuildHold();
        return;
      }
      delivered.push({ channel: o.channel, text: o.text, origin: o.origin, deliveryId: o.deliveryId });
    },
    describe: async (_worker, running) => {
      background.described.push(running);
      if (running) return view({ status: 'running' });
      return view(external.on ? { status: 'external', waitpoints: 1 } : {});
    },
    now: () => 1_000,
    track: (delta) => {
      busy.count += delta;
      if (busy.count === 0 && delta < 0) busy.idleAt.push(delivered.length);
    },
    outbox: opts.outbox ?? new TeamOutboxRepo(path.join(process.env.CORTEX_HOME!, 'data', `team-outbox-${++outboxSeq}.json`)),
    scheduleRetry: () => { retries += 1; },
    takeTurnReported: (id, executionId) => takeTurnReported(id, executionId),
    backgroundWork: () => background.on,
    inbox,
    recordProgress: async (lead, row) => { progress.push({ lead: lead.sessionId, ...row }); },
  };
  return { d, delivered, sessions, busy, hold, progress, background, external, inbox, retries: () => retries };
}

beforeEach(() => { _resetTeamState(); });

const completed = (extra: Record<string, unknown> = {}) => ({
  sessionId: 'worker', status: 'completed' as const, finalOutput: 'Done. Output in out/report.md', trigger: 'team-lead', ...extra,
});

/** Wait for the bus-driven delivery chain (outbox file writes included) instead of a fixed sleep,
 *  which a loaded CI runner can outlast. */
async function untilDelivered(delivered: unknown[], count = 1, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (delivered.length < count && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
}

test('a turn that leaves the worker settled reports its final reply, with a status line', async () => {
  const { d, delivered } = deps();
  await onWorkerTurnCompleted(completed(), d);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].channel, 'web:lead');
  assert.equal(delivered[0].origin, 'worker-result');
  assert.equal(delivered[0].text, '[Worker alpha · completed]\nstatus idle\n\nDone. Output in out/report.md');
});

test('settled turns started by anything but the human are reported, as are failures and stops', async () => {
  for (const [trigger, status] of [['agent-result', 'completed'], ['external-signal', 'failed'], ['ask-user-answer', 'stopped']] as const) {
    const { d, delivered } = deps();
    await onWorkerTurnCompleted(completed({ trigger, status, finalOutput: status === 'stopped' ? '' : 'x' }), d);
    assert.equal(delivered.length, 1, trigger);
    assert.match(delivered[0].text, new RegExp(`^\\[Worker alpha · ${status}\\]`));
  }
  const { d, delivered } = deps();
  await onWorkerTurnCompleted(completed({ status: 'stopped', finalOutput: '' }), d);
  assert.match(delivered[0].text, /stopped before a final reply/);
});

test('a turn the human started in the worker is not reported, only flagged on the roster', async () => {
  const { d, delivered } = deps();
  await onWorkerTurnCompleted(completed({ trigger: 'web-user' }), d);
  assert.equal(delivered.length, 0);
  const team = await describeTeam('lead', {
    isRunning: () => false, isQueued: () => false, pendingInteractions: () => [], openWaitpoints: async () => 0, monitors: async () => 0,
    history: async () => null, now: () => 0,
  }, async () => [WORKER as any]);
  assert.equal(team[0].userTouched, true);
  assert.equal(team[0].lastReport, null, 'the human turn is not the lead’s report');
});

test('nothing is reported with team mode off, without a lead, or for a non-worker', async () => {
  for (const opts of [{ enabled: false }, { lead: false }]) {
    const { d, delivered } = deps(opts);
    await onWorkerTurnCompleted(completed(), d);
    assert.equal(delivered.length, 0);
  }
  const { d, delivered } = deps();
  await onWorkerTurnCompleted(completed({ sessionId: 'lead' }), d);
  assert.equal(delivered.length, 0);
});

test('a long report is capped with a pointer to the full text, which worker_list keeps', async () => {
  const { d, delivered } = deps();
  await onWorkerTurnCompleted(completed({ finalOutput: 'y'.repeat(REPORT_MAX_CHARS + 50) }), d);
  assert.match(delivered[0].text, /Truncated\. Call worker_list\("alpha"\)/);
  const team = await describeTeam('lead', {
    isRunning: () => false, isQueued: () => false, pendingInteractions: () => [], openWaitpoints: async () => 0, monitors: async () => 0,
    history: async () => null, now: () => 0,
  }, async () => [WORKER as any]);
  assert.equal(team[0].lastReport!.text.length, REPORT_MAX_CHARS + 50);
});

test('installTeamDelivery reports from the session.turn.completed event', async () => {
  const bus = new EventBus();
  const { d, delivered } = deps();
  installTeamDelivery(bus, d);
  bus.publish({ type: 'session.turn.completed', channel: 'web:worker', ...completed() });
  await untilDelivered(delivered);
  assert.equal(delivered.length, 1);
});

// ── routine updates and the lead inbox ─────────────────────────────────────

/** A worker turn of run `exec-1` whose final reply is routine: something armed will wake it again. */
function routineTurn(h: ReturnType<typeof deps>, extra: Record<string, unknown> = {}) {
  h.external.on = true;
  return completed({ executionId: 'exec-1', ...extra });
}

test('a final reply while something will wake the worker again is routine, not a wake', async () => {
  const h = deps();
  h.background.on = true;
  await onWorkerTurnCompleted(completed({ finalOutput: 'Step 1 done; the download keeps running.' }), h.d);
  h.background.on = false;
  h.external.on = true;
  await onWorkerTurnCompleted(completed({ finalOutput: 'Step 2 started.', trigger: 'external-signal' }), h.d);
  assert.equal(h.delivered.length, 0);
  assert.deepEqual(h.progress.map(p => p.text), ['Step 1 done; the download keeps running.', 'Step 2 started.']);
  assert.deepEqual(h.background.described, [true, false], 'a backgrounded agent keeps it running past the turn');
});

test('the status line of a report does not count the ending turn itself as running', async () => {
  const { d, delivered, background } = deps();
  await onWorkerTurnCompleted(completed(), d);
  assert.deepEqual(background.described, [false, false]);
  assert.match(delivered[0].text, /\nstatus idle\n/);
});

test('a routine turn is a progress row and an unread inbox item, and wakes nobody', async () => {
  const h = deps();
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: '\nDownload at 40%, nothing new.\nDetails: 12 GB of 30.' }), h.d);
  assert.equal(h.delivered.length, 0);
  assert.deepEqual(h.progress, [{
    lead: 'lead', text: 'Download at 40%, nothing new.\nDetails: 12 GB of 30.', worker: { name: 'alpha', sessionId: 'worker' },
    ts: new Date(1_000).toISOString(),
  }]);
  assert.deepEqual(await h.inbox.take('lead'), [{
    workerId: 'worker', name: 'alpha', items: [{ at: 1_000, text: 'Download at 40%, nothing new.' }], dropped: 0,
  }]);
  const team = await describeTeam('lead', {
    isRunning: () => false, isQueued: () => false, pendingInteractions: () => [], openWaitpoints: async () => 0, monitors: async () => 0,
    history: async () => null, now: () => 0,
  }, async () => [WORKER as any]);
  assert.match(team[0].lastReport!.text, /Download at 40%, nothing new\./, 'worker_list still shows the latest reply');
});

test('after a report the turn\'s final reply stays with the worker, even when it leaves it settled', async () => {
  const { d, delivered, progress } = deps();
  noteTurnReported('worker', 'exec-1');
  await onWorkerTurnCompleted(completed({ executionId: 'exec-1', finalOutput: 'Reported above.' }), d);
  assert.equal(delivered.length, 0);
  assert.deepEqual(progress, []);
});

test('a report note covers only the run it was made in, and is consumed by its turn', async () => {
  const { d, delivered } = deps();
  noteTurnReported('worker', 'exec-old');
  await onWorkerTurnCompleted(completed({ executionId: 'exec-new' }), d);
  assert.equal(delivered.length, 1, 'a note left by another run does not hide this reply');
  assert.equal(takeTurnReported('worker', 'exec-old'), false, 'the stale note was consumed');
});

test('a failed or stopped turn reports even after a report', async () => {
  for (const status of ['failed', 'stopped'] as const) {
    const { d, delivered, progress } = deps();
    noteTurnReported('worker', 'exec-1');
    await onWorkerTurnCompleted(completed({ executionId: 'exec-1', status, finalOutput: 'x' }), d);
    assert.equal(delivered.length, 1, status);
    assert.deepEqual(progress, []);
  }
});

test('a report note in a turn the user typed is consumed and the reply is not passed on', async () => {
  const { d, delivered, progress } = deps();
  noteTurnReported('worker', 'exec-1');
  await onWorkerTurnCompleted(completed({ executionId: 'exec-1', trigger: 'web-user' }), d);
  assert.equal(delivered.length, 0);
  assert.deepEqual(progress, []);
  assert.equal(takeTurnReported('worker', 'exec-1'), false);
});

test('the next report carries the unread routine updates as its last section, then they are read', async () => {
  const h = deps();
  const { d, delivered, inbox } = h;
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Download at 40%' }), d);
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Download at 80%' }), d);
  h.external.on = false;
  await onWorkerTurnCompleted(completed({ finalOutput: 'Download finished: data/set.tar' }), d);
  assert.equal(delivered.length, 1);
  const [report, digest] = delivered[0].text.split(`\n\n${UNREAD_DIGEST_HEADER}\n`);
  assert.match(report, /Download finished: data\/set\.tar$/);
  assert.match(digest, /^alpha:\n- \d\d(-\d\d \d\d)?:\d\d Download at 40%\n- \S+( \S+)? Download at 80%$/);
  assert.deepEqual(await inbox.take('lead'), [], 'read once given');
  await onWorkerTurnCompleted(completed({ finalOutput: 'Next' }), d);
  assert.ok(!delivered[1].text.includes(UNREAD_DIGEST_HEADER), 'nothing unread, no section');
});

test('a report_to_lead report is delivered at once with the unread updates', async () => {
  const h = deps();
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Still training, epoch 3' }), h.d);
  assert.equal(await deliverWorkerReport('worker', 'Epoch 5 eval: 0.81, checkpoint at ckpt/5', h.d), 'delivered');
  assert.equal(h.delivered[0].origin, 'worker-result');
  assert.match(h.delivered[0].deliveryId!, /^worker-result:worker:report:/);
  assert.match(h.delivered[0].text, new RegExp(`^\\[Worker alpha · report\\]\\nstatus .*\\n\\nEpoch 5 eval: 0\\.81, checkpoint at ckpt/5\\n\\n\\${UNREAD_DIGEST_HEADER}\\nalpha:\\n- .* Still training, epoch 3$`));
  assert.equal(await deliverWorkerReport('worker', 'second', h.d), 'delivered');
  assert.notEqual(h.delivered[1].deliveryId, h.delivered[0].deliveryId, 'each report has its own identity');
  const team = await describeTeam('lead', {
    isRunning: () => false, isQueued: () => false, pendingInteractions: () => [], openWaitpoints: async () => 0, monitors: async () => 0,
    history: async () => null, now: () => 0,
  }, async () => [WORKER as any]);
  assert.deepEqual(team[0].lastReport, { status: 'report', text: 'second', at: 1_000 });
});

test('a report_to_lead report goes nowhere without a lead or with team mode off', async () => {
  for (const opts of [{ enabled: false }, { lead: false }]) {
    const { d, delivered } = deps(opts);
    assert.equal(await deliverWorkerReport('worker', 'x', d), 'no-lead');
    assert.equal(delivered.length, 0);
  }
});

test('updates taken for a report a restart refused are unread again', async () => {
  const h = deps();
  const { d, delivered, hold, inbox } = h;
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Routine check ok' }), d);
  h.external.on = false;
  hold.on = true;
  await onWorkerTurnCompleted(completed({ finalOutput: 'Report' }), d);
  assert.equal(await deliverWorkerReport('worker', 'Tool report', d), 'kept');
  assert.equal(delivered.length, 0);
  assert.equal((await d.outbox.list()).length, 2, 'both kept for after the restart');
  const unread = await inbox.take('lead');
  assert.deepEqual(unread.map(w => w.items.map(i => i.text)), [['Routine check ok']]);
});

test('the inbox keeps the newest updates per worker and says how many older ones it dropped', async () => {
  const inbox = new TeamInboxRepo(path.join(process.env.CORTEX_HOME!, 'data', 'team-inbox-cap.json'), 2);
  for (const [at, text] of [[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']] as const) {
    await inbox.add('lead', { workerId: 'w1', name: 'alpha' }, { at, text });
  }
  await inbox.add('lead', { workerId: 'w2', name: 'beta' }, { at: 0, text: 'z' });
  await inbox.add('other-lead', { workerId: 'w3', name: 'gamma' }, { at: 5, text: 'y' });
  const taken = await inbox.take('lead');
  assert.deepEqual(taken, [
    { workerId: 'w2', name: 'beta', items: [{ at: 0, text: 'z' }], dropped: 0 },
    { workerId: 'w1', name: 'alpha', items: [{ at: 3, text: 'c' }, { at: 4, text: 'd' }], dropped: 2 },
  ]);
  await inbox.add('lead', { workerId: 'w1', name: 'alpha' }, { at: 9, text: 'e' });
  await inbox.restore('lead', taken);
  assert.deepEqual((await inbox.take('lead')).find(w => w.workerId === 'w1'),
    { workerId: 'w1', name: 'alpha', items: [{ at: 4, text: 'd' }, { at: 9, text: 'e' }], dropped: 3 });
  assert.equal((await new TeamInboxRepo(path.join(process.env.CORTEX_HOME!, 'data', 'team-inbox-cap.json')).take('other-lead')).length, 1,
    'persisted across instances');
});

test('the digest lists each worker under its name, one line per update, with times', () => {
  const now = new Date(2026, 9, 11, 15, 0).getTime();
  const digest = formatUnreadDigest([
    { workerId: 'w1', name: 'alpha', items: [{ at: new Date(2026, 9, 11, 9, 5).getTime(), text: 'Download at 40%' }], dropped: 0 },
    { workerId: 'w2', name: 'beta', items: [{ at: new Date(2026, 9, 10, 23, 59).getTime(), text: 'Check ok' }], dropped: 3 },
  ], now);
  assert.equal(digest, [
    '[Unread routine updates]',
    'alpha:',
    '- 09:05 Download at 40%',
    'beta (3 older not shown):',
    '- 10-10 23:59 Check ok',
  ].join('\n'));
  assert.equal(formatUnreadDigest([], now), '');
  assert.equal(inboxLine('\n  **Status**: fine\nmore'), '**Status**: fine');
  assert.equal(inboxLine('x'.repeat(300)).length, 200);
});

// ── restart safety ──────────────────────────────────────────────────────────

test('the process stays busy from the worker turn ending until the lead has the report', async () => {
  const bus = new EventBus();
  const { d, delivered, busy } = deps();
  installTeamDelivery(bus, d);
  // The worker's turn holds its own count; its ending is published before the turn releases it.
  d.track(+1);
  bus.publish({ type: 'session.turn.completed', channel: 'web:worker', ...completed() });
  d.track(-1);
  assert.equal(busy.count, 1, 'the handoff holds the count the turn just let go of');
  await untilDelivered(delivered);
  for (const deadline = Date.now() + 3_000; busy.idleAt.length === 0 && Date.now() < deadline;) {
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(delivered.length, 1);
  assert.deepEqual(busy.idleAt, [1], 'the only idle comes after the report was admitted');
});

test('a report refused by a pending restart is kept, not lost, and the bracket still closes once', async () => {
  const { d, delivered, busy, hold, retries } = deps();
  hold.on = true;
  await onWorkerTurnCompleted(completed({ status: 'failed', finalOutput: 'Broke at step 3' }), d);
  assert.equal(delivered.length, 0);
  assert.equal(busy.count, 0);
  assert.deepEqual(busy.idleAt, [0], 'idle only after the report is on disk');
  assert.equal(retries(), 1, 'retried in case the restart never comes');
  const kept = await d.outbox.list();
  assert.equal(kept.length, 1);
  assert.deepEqual(
    { leadId: kept[0].leadId, workerId: kept[0].workerId, status: kept[0].status, text: kept[0].text, at: kept[0].at },
    { leadId: 'lead', workerId: 'worker', status: 'failed', text: 'Broke at step 3', at: 1_000 },
  );
});

test('kept reports survive a fresh process and are delivered to the lead, then cleared', async () => {
  const file = path.join(process.env.CORTEX_HOME!, 'data', 'team-outbox-restart.json');
  const before = deps({ outbox: new TeamOutboxRepo(file) });
  before.hold.on = true;
  await onWorkerTurnCompleted(completed({ finalOutput: 'All tests pass' }), before.d);

  // The restart: memory is gone, the file is not.
  _resetTeamState();
  const after = deps({ outbox: new TeamOutboxRepo(file) });
  assert.equal(await flushTeamOutbox(after.d), 1);
  assert.equal(after.delivered.length, 1);
  assert.equal(after.delivered[0].channel, 'web:lead');
  assert.equal(after.delivered[0].origin, 'worker-result');
  assert.match(after.delivered[0].text, /^\[Worker alpha · completed\][\s\S]*All tests pass$/);
  assert.deepEqual(await new TeamOutboxRepo(file).list(), []);
  assert.equal(after.busy.count, 0);
  const team = await describeTeam('lead', {
    isRunning: () => false, isQueued: () => false, pendingInteractions: () => [], openWaitpoints: async () => 0, monitors: async () => 0,
    history: async () => ({ events: [{ type: 'assistant', text: 'something else', ts: '' }] } as any), now: () => 0,
  }, async () => [WORKER as any]);
  assert.equal(team[0].lastReport!.text, 'All tests pass', 'worker_list shows what the lead was just given');
});

test('a flush still under a hold keeps the report for the retry', async () => {
  const { d, delivered, hold, retries } = deps();
  await d.outbox.add({ id: 'worker:1', leadId: 'lead', workerId: 'worker', status: 'completed', text: 'x', at: 1 });
  hold.on = true;
  assert.equal(await flushTeamOutbox(d), 0);
  assert.equal(delivered.length, 0);
  assert.equal((await d.outbox.list()).length, 1);
  assert.equal(retries(), 1);
  hold.on = false;
  assert.equal(await flushTeamOutbox(d), 1);
  assert.deepEqual(await d.outbox.list(), []);
});

test('kept reports whose lead is gone, or that meet team mode off, are dropped', async () => {
  const gone = deps({ lead: false });
  await gone.d.outbox.add({ id: 'worker:1', leadId: 'lead', workerId: 'worker', status: 'completed', text: 'x', at: 1 });
  assert.equal(await flushTeamOutbox(gone.d), 0);
  assert.deepEqual(await gone.d.outbox.list(), []);

  const off = deps({ enabled: false });
  await off.d.outbox.add({ id: 'worker:1', leadId: 'lead', workerId: 'worker', status: 'completed', text: 'x', at: 1 });
  assert.equal(await flushTeamOutbox(off.d), 0);
  assert.equal(off.delivered.length, 0);
  assert.deepEqual(await off.d.outbox.list(), []);
});

test('worker execution identities survive retry without timestamp-only keys', async () => {
  const file = path.join(process.env.CORTEX_HOME!, 'data', 'team-outbox-source-id.json');
  const before = deps({ outbox: new TeamOutboxRepo(file) });
  const attempts: Array<string | undefined> = [];
  before.d.deliver = async opts => {
    attempts.push(opts.deliveryId);
    throw new Error('quota outbox write failed');
  };
  await assert.rejects(onWorkerTurnCompleted(completed({ executionId: 'exec-durable' }), before.d), /write failed/);
  assert.equal((await before.d.outbox.list()).length, 1);
  const after = deps({ outbox: new TeamOutboxRepo(file) });
  assert.equal(await flushTeamOutbox(after.d), 1);
  assert.ok(attempts[0]?.includes('exec-durable'));
  assert.equal(after.delivered[0].deliveryId, attempts[0]);
});

test('a failing report handoff restores unread updates and retains its outbox until retry', async () => {
  const h = deps();
  const { d, delivered, inbox, retries } = h;
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Routine retained' }), d);
  h.external.on = false;
  const deliver = d.deliver;
  d.deliver = async () => { throw new Error('no adapter'); };
  await assert.rejects(onWorkerTurnCompleted(completed({ executionId: 'exec-fail' }), d), /no adapter/);
  assert.equal((await d.outbox.list()).length, 1);
  assert.equal(retries(), 1);
  const unread = await inbox.take('lead');
  assert.equal(unread[0].items[0].text, 'Routine retained');
  await inbox.restore('lead', unread);
  await assert.rejects(flushTeamOutbox(d), /no adapter/);
  assert.equal(retries(), 2);
  d.deliver = deliver;
  assert.equal(await flushTeamOutbox(d), 1);
  assert.match(delivered[0].text, /Routine retained/);
  assert.deepEqual(await d.outbox.list(), []);
});

test('a report remains in the outbox while gateway durable handoff awaits', async () => {
  const { d } = deps();
  d.deliver = async opts => {
    const kept = await d.outbox.list();
    assert.equal(kept.length, 1);
    assert.ok(opts.deliveryId);
  };
  await onWorkerTurnCompleted(completed({ executionId: 'exec-await' }), d);
  assert.deepEqual(await d.outbox.list(), []);
});

test('a report_to_lead report whose handoff fails is kept for the retry and restores its digest', async () => {
  const h = deps();
  await onWorkerTurnCompleted(routineTurn(h, { finalOutput: 'Unread on failure' }), h.d);
  h.d.deliver = async () => { throw new Error('persist failed'); };
  assert.equal(await deliverWorkerReport('worker', 'Result', h.d), 'kept');
  assert.equal((await h.d.outbox.list()).length, 1);
  assert.equal(h.retries(), 1);
  assert.equal((await h.inbox.take('lead'))[0].items[0].text, 'Unread on failure');
  assert.equal(h.busy.count, 0);
});

test('with team mode off the subscriber takes no busy bracket', async () => {
  const { d, busy } = deps({ enabled: false });
  await onWorkerTurnCompleted(completed(), d);
  assert.deepEqual(busy, { count: 0, idleAt: [] });
});
