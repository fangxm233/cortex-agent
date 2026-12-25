// When the login a conversation runs on has to be signed in again, its runs go on another login
// and the chat is told so once — not on every run, and not when the choice simply no longer exists.
import { beforeEach, describe, expect, it } from 'vitest';
import type { EngineSelection } from '../../../src/domain/agents/engine-selection.js';
import {
  _resetLoginFallbackAnnouncements, announceLoginFallback, loginStoodInFor, type LoginFallbackDeps,
} from '../../../src/domain/runs/login-fallback.js';

const claude = (connection: string | null): EngineSelection =>
  ({ backend: 'claude', provider: null, model: 'claude-opus', thinking: null, connection });
const codex = (connection: string | null): EngineSelection =>
  ({ backend: 'pi', provider: 'openai-codex', model: 'gpt-5', thinking: null, connection });
const deps = (subscriptionRejected = false): LoginFallbackDeps => ({
  findAccount: ({ id }) => ({ school: { label: 'School' }, team: { label: 'Team' } })[id] ?? null,
  subscriptionRejected: () => subscriptionRejected,
});

describe('which login a run stands in for', () => {
  it('names the account a Claude or a Codex conversation chose when its run is elsewhere', () => {
    expect(loginStoodInFor(claude('school'), claude('subscription'), deps())).toBe('School');
    expect(loginStoodInFor(codex('team'), codex(null), deps())).toBe('Team');
    expect(loginStoodInFor(claude('school'), claude('school'), deps())).toBeNull();
  });

  it('names the subscription only when it was refused, chosen or followed by default', () => {
    for (const chosen of [claude(null), claude('subscription')]) {
      expect(loginStoodInFor(chosen, claude('school'), deps(true))).toBe('Claude subscription');
      expect(loginStoodInFor(chosen, claude('school'), deps(false))).toBeNull();
    }
  });

  it('says nothing when no other Claude login is left to stand in', () => {
    expect(loginStoodInFor(claude(null), claude(null), deps(true))).toBeNull();
    expect(loginStoodInFor(claude('school'), claude(null), deps())).toBeNull();
  });

  it('says nothing for a deleted account, a model on another provider or no choice at all', () => {
    expect(loginStoodInFor(claude('gone'), claude('subscription'), deps())).toBeNull();
    expect(loginStoodInFor(claude('school'), codex(null), deps())).toBeNull();
    expect(loginStoodInFor(codex(null), codex(null), deps())).toBeNull();
    expect(loginStoodInFor(null, claude('subscription'), deps())).toBeNull();
  });
});

describe('telling the chat', () => {
  beforeEach(_resetLoginFallbackAnnouncements);

  it('is news once per pair, and again after the conversation was back on its own login', () => {
    const pair = { from: 'School', to: 'Claude subscription' };
    expect(announceLoginFallback('web:a', pair)).toBe(true);
    expect(announceLoginFallback('web:a', pair)).toBe(false);
    expect(announceLoginFallback('web:b', pair)).toBe(true);
    expect(announceLoginFallback('web:a', { ...pair, to: 'Work' })).toBe(true);
    expect(announceLoginFallback('web:a', null)).toBe(false);
    expect(announceLoginFallback('web:a', { ...pair, to: 'Work' })).toBe(true);
  });
});
