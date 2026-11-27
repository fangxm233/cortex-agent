import { test } from 'vitest';
import assert from 'node:assert/strict';
import { ClaudeAdapter } from '../../src/agent-adapter/claude/adapter.js';
import { PIAdapter } from '../../src/agent-adapter/pi/adapter.js';
import { engineSpecFixture } from '../engine-spec-fixture.js';
import { DATA_DIR } from '../../src/core/paths.js';
import path from 'node:path';

test('deferred Claude recovery refuses missing original history before any process can open', () => {
  const spec = engineSpecFixture({ sessionId: 'missing-pinned', sessionKey: 'pinned', resume: true });
  (spec.resume as any).requireExisting = true;
  assert.throws(() => new ClaudeAdapter().claudeResumeTarget(spec), { code: 'PINNED_BACKEND_UNAVAILABLE' });
});
test('deferred PI recovery refuses missing original history before starting its runtime', () => {
  const spec = engineSpecFixture({ sessionId: 'missing-pinned', sessionKey: 'pinned', resume: true });
  spec.backend = { kind: 'pi' }; (spec.resume as any).requireExisting = true;
  let runtimes = 0;
  const adapter = new PIAdapter((async () => { runtimes++; throw new Error('must not start'); }) as any, path.join(DATA_DIR, 'pinned-sessions'));
  assert.throws(() => adapter.open(spec), { code: 'PINNED_BACKEND_UNAVAILABLE' });
  assert.equal(runtimes, 0);
});
