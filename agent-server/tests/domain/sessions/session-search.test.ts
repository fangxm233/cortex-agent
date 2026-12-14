import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { HistoryEvent } from '../../../src/store/conversation-history-repo.js';
import type { Session } from '../../../src/store/session-registry-repo.js';
import {
  findTurnHits, overlapsWindow, parseTimeBound, rawTextMayMatch, sessionSource, MAX_TURN_HITS,
} from '../../../src/domain/sessions/session-search.js';

const NOW = new Date('2026-12-14T12:00:00.000Z');

/** Turns are numbered from 1; the history's turnIndex from 0. */
function user(turn: number, text: string, ts = `2026-12-1${turn}T10:00:00.000Z`): HistoryEvent {
  return { type: 'user', text, ts, turnIndex: turn - 1 };
}

function assistant(turn: number, text: string, extra: Partial<HistoryEvent> = {}): HistoryEvent {
  return { type: 'assistant', text, ts: `2026-12-1${turn}T10:01:00.000Z`, turnIndex: turn - 1, ...extra };
}

function rawLine(ev: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(ev), 'utf8').toString('latin1');
}

// ── Time bounds ──

test('a time bound is a relative span, a UTC day or an ISO time; --until takes the whole day', () => {
  assert.equal(parseTimeBound('7d', 'since', NOW), Date.parse('2026-12-07T12:00:00.000Z'));
  assert.equal(parseTimeBound('12h', 'since', NOW), Date.parse('2026-12-14T00:00:00.000Z'));
  assert.equal(parseTimeBound('2026-12-01', 'since', NOW), Date.parse('2026-12-01T00:00:00.000Z'));
  assert.equal(parseTimeBound('2026-12-01', 'until', NOW), Date.parse('2026-12-02T00:00:00.000Z') - 1);
  assert.equal(parseTimeBound('2026-12-01T08:30:00Z', 'until', NOW), Date.parse('2026-12-01T08:30:00Z'));
  for (const bad of ['yesterday', '7w', '', '2026-13-01']) assert.equal(parseTimeBound(bad, 'since', NOW), null, bad);
});

test('a session is in the window when its activity overlaps it', () => {
  const s = { createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: '2026-12-05T00:00:00.000Z' };
  const at = (iso: string) => Date.parse(iso);
  assert.equal(overlapsWindow(s, { since: null, until: null }), true);
  assert.equal(overlapsWindow(s, { since: at('2026-12-04T00:00:00Z'), until: null }), true);
  assert.equal(overlapsWindow(s, { since: at('2026-12-06T00:00:00Z'), until: null }), false);
  assert.equal(overlapsWindow(s, { since: null, until: at('2026-11-30T00:00:00Z') }), false);
  assert.equal(overlapsWindow(s, { since: at('2026-12-02T00:00:00Z'), until: at('2026-12-03T00:00:00Z') }), true);
});

// ── Origin ──

test('a session with a team lead is a worker; otherwise its recorded origin, direct by default', () => {
  assert.equal(sessionSource({ origin: 'direct', teamLeadId: 'lead-1' } as Session), 'worker');
  assert.equal(sessionSource({ origin: 'scheduled' } as Session), 'scheduled');
  assert.equal(sessionSource({} as Session), 'direct');
});

// ── Raw prefilter ──

test('the raw prefilter looks only at user, assistant and interaction lines, ignoring case', () => {
  const raw = [
    rawLine({ type: 'user', text: 'Tune the Reward shaping', ts: 't' }),
    rawLine({ type: 'debug-tool-result', text: 'quota exceeded', ts: 't' }),
    rawLine({ type: 'assistant', text: '日程默认显示已完成', ts: 't' }),
  ].join('\n');
  assert.equal(rawTextMayMatch(raw, 'reward'), true);
  assert.equal(rawTextMayMatch(raw, '显示已完成'), true);
  assert.equal(rawTextMayMatch(raw, 'quota'), false, 'tool output is not searched');
  assert.equal(rawTextMayMatch(raw, 'absent'), false);
  assert.equal(rawTextMayMatch(rawLine({ type: 'user', text: 'say "hi"\nthen' }), '"hi"'), true, 'JSON escapes are matched');
});

// ── Turn hits ──

test('hits name the turn and side that matched, with a snippet around the match', () => {
  const events = [
    user(1, 'design the quota gate'),
    assistant(1, 'The gate is done.'),
    user(2, 'ship it'),
    assistant(2, `${'x'.repeat(200)} the QUOTA check now runs first ${'y'.repeat(200)}`),
    { ...assistant(2, 'quota inside a subagent'), subagentId: 'sub-1' },
  ];
  const { count, hits } = findTurnHits(events, 'quota', { since: null, until: null });
  assert.equal(count, 2);
  assert.deepEqual(hits.map(h => [h.turn, h.role]), [[1, 'user'], [2, 'assistant']]);
  assert.equal(hits[0].snippet, 'design the quota gate');
  assert.equal(hits[0].systemOrigin, undefined);
  const report = findTurnHits([{ ...user(1, 'quota report'), systemOrigin: 'agent-result' } as HistoryEvent], 'quota', { since: null, until: null });
  assert.equal(report.hits[0].systemOrigin, 'agent-result');
  assert.match(hits[1].snippet, /^….*the QUOTA check now runs first.*…$/);
  assert.ok(hits[1].snippet.length < 160);
});

test('hits keep only turns inside the window and the most recent ones past the cap', () => {
  const events = [user(1, 'quota a'), user(2, 'quota b'), user(3, 'quota c')];
  const window = { since: Date.parse('2026-12-12T00:00:00Z'), until: Date.parse('2026-12-12T23:59:59Z') };
  assert.deepEqual(findTurnHits(events, 'quota', window).hits.map(h => h.turn), [2]);
  const many = Array.from({ length: MAX_TURN_HITS + 3 }, (_, i) => user(i + 1, `quota ${i}`, '2026-12-01T00:00:00.000Z'));
  const capped = findTurnHits(many, 'quota', { since: null, until: null });
  assert.equal(capped.count, MAX_TURN_HITS + 3);
  assert.equal(capped.hits.length, MAX_TURN_HITS);
  assert.equal(capped.hits[0].turn, 4, 'the earliest matches are dropped');
  assert.equal(capped.hits.at(-1)!.turn, MAX_TURN_HITS + 3);
});
