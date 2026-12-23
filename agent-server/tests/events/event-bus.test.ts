import { test, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const liveSettings = vi.hoisted(() => ({ eventLog: true }));
vi.mock('@core/settings.js', () => ({ getSettings: () => liveSettings }));

import { EventBus } from '../../src/events/event-bus.js';
import { createEventLogger } from '../../src/events/event-logger.js';
import type { CortexEvent } from '../../src/events/event-types.js';

// ── Shared tmp directory ───────────────────────────────────────────────────

let tmpDir: string;

beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-events-test-'));
});

beforeEach(() => {
  liveSettings.eventLog = true;
});

afterAll(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ── (a) fan-out order ─────────────────────────────────────────────────────

test('fan-out order — handlers called in subscription-registration order', () => {
  const bus = new EventBus();
  const order: string[] = [];

  bus.subscribe('rate-limit.changed', () => { order.push('h1'); });
  bus.subscribe('rate-limit.changed', () => { order.push('h2'); });
  bus.subscribe('*', () => { order.push('h3'); });

  bus.publish({ type: 'rate-limit.changed' });

  assert.deepEqual(order, ['h1', 'h2', 'h3'],
    'handlers must fire in the order they were subscribed');
});

test('fan-out order — typed and wildcard handlers interleave in registration order', () => {
  const bus = new EventBus();
  const order: string[] = [];
  bus.subscribe('*', () => { order.push('w1'); });
  bus.subscribe('rate-limit.changed', () => { order.push('t1'); });
  bus.subscribe('agent.completed' as never, () => { order.push('other'); });
  bus.subscribe('*', () => { order.push('w2'); });
  bus.subscribe('rate-limit.changed', () => { order.push('t2'); });

  bus.publish({ type: 'rate-limit.changed' });

  assert.deepEqual(order, ['w1', 't1', 'w2', 't2']);
});

test('unsubscribe — inside a handler skips nothing already snapshotted, and removes for later publishes', () => {
  const bus = new EventBus();
  const order: string[] = [];
  const first = bus.subscribe('rate-limit.changed', () => { order.push('a'); first.unsubscribe(); second.unsubscribe(); });
  const second = bus.subscribe('rate-limit.changed', () => { order.push('b'); });
  const wild = bus.subscribe('*', () => { order.push('w'); });

  bus.publish({ type: 'rate-limit.changed' });
  wild.unsubscribe();
  bus.publish({ type: 'rate-limit.changed' });

  assert.deepEqual(order, ['a', 'b', 'w']);
});

// ── (b) handler error doesn't block + emits meta event ───────────────────

test('handler error — does not block subsequent handlers and emits event-bus.handler-failed', () => {
  const bus = new EventBus();

  const metaEvents: CortexEvent[] = [];
  bus.subscribe('event-bus.handler-failed', (e) => { metaEvents.push(e); });

  let h2Called = false;
  bus.subscribe('rate-limit.changed', () => { throw new Error('boom'); });
  bus.subscribe('rate-limit.changed', () => { h2Called = true; });

  bus.publish({ type: 'rate-limit.changed' });

  assert.ok(h2Called, 'handler after the failing one must still be called');
  assert.equal(metaEvents.length, 1, 'exactly one event-bus.handler-failed meta event');
  assert.equal(
    (metaEvents[0] as Extract<CortexEvent, { type: 'event-bus.handler-failed' }>).error,
    'boom',
    'meta event must carry the error message',
  );
});

// ── (c) logger backpressure drops oldest ─────────────────────────────────

test('logger backpressure — drops oldest event and emits event-logger.dropped when buffer is full', async () => {
  const logDir = path.join(tmpDir, 'bp-test');
  const bus = new EventBus();

  const droppedEvents: CortexEvent[] = [];
  bus.subscribe('event-logger.dropped', (e) => { droppedEvents.push(e); });

  createEventLogger(bus, { bufferSize: 3, logDir });

  // Publish 4 events to a buffer of size 3: the 4th triggers a drop of the 1st
  bus.publish({ type: 'system.notice', level: 'info', text: 'k1' });
  bus.publish({ type: 'system.notice', level: 'info', text: 'k2' });
  bus.publish({ type: 'system.notice', level: 'info', text: 'k3' });
  bus.publish({ type: 'system.notice', level: 'info', text: 'k4' });

  await bus.close();

  assert.ok(droppedEvents.length >= 1, 'event-logger.dropped must be emitted at least once');

  // Verify k1 was dropped: the written file must not contain "k1"
  const files = await fs.readdir(logDir);
  assert.ok(files.length >= 1, 'at least one log file must have been written');

  const content = await fs.readFile(path.join(logDir, files[0]), 'utf8');
  const lines = content.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const texts = lines.map((e: any) => e.payload?.text).filter(Boolean);

  assert.ok(!texts.includes('k1'), 'k1 (oldest) must have been dropped from the log');
  assert.ok(texts.includes('k4'), 'k4 (newest) must be present in the log');
});

// ── (c2) transient events are not logged ─────────────────────────────────

test('logger skips session.message.delta — a preview is never persisted, and it would dominate the log', async () => {
  const logDir = path.join(tmpDir, 'delta-skip-test');
  const bus = new EventBus();
  createEventLogger(bus, { logDir });

  // A single reply produces dozens of these; the authoritative session.message follows and IS logged.
  for (let i = 0; i < 40; i++) {
    bus.publish({ type: 'session.message.delta', sessionId: 's1', channel: 'web:c', blockId: 'msg_A:1', text: 'chunk', seq: i });
  }
  bus.publish({ type: 'session.message', sessionId: 's1', channel: 'web:c', role: 'assistant', text: 'the whole reply', blockId: 'msg_A:1' });

  await bus.close();

  const files = await fs.readdir(logDir);
  const content = await fs.readFile(path.join(logDir, files[0]), 'utf8');
  const lines = content.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const types = lines.map((e: any) => e.type);

  assert.ok(!types.includes('session.message.delta'), 'deltas must not reach the event log');
  assert.ok(types.includes('session.message'), 'the complete message is still logged');
});

// ── (d) SIGTERM flush writes to disk ─────────────────────────────────────

test('SIGTERM flush — bus.close() drains buffered events to disk', async () => {
  const logDir = path.join(tmpDir, 'flush-test');
  const bus = new EventBus();
  createEventLogger(bus, { logDir });

  // Publish 5 events (well below buffer threshold; flush timer is unref'd so
  // it may not fire in test — bus.close() must flush them explicitly)
  for (let i = 0; i < 5; i++) {
    bus.publish({ type: 'system.notice', level: 'info', text: `job-${i}` });
  }

  await bus.close();

  const files = await fs.readdir(logDir);
  assert.ok(files.length >= 1, 'log file must exist after bus.close()');

  const content = await fs.readFile(path.join(logDir, files[0]), 'utf8');
  const lines = content.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 5, 'all 5 events must have been flushed to disk');
});

// ── (e) live event-log toggle ─────────────────────────────────────────────

test('event logger stops and resumes appending and flushing after a runtime settings flip', async () => {
  const logDir = path.join(tmpDir, 'hot-toggle-test');
  const bus = new EventBus();
  createEventLogger(bus, { logDir });

  bus.publish({ type: 'system.notice', level: 'info', text: 'before-disable' });
  liveSettings.eventLog = false;
  bus.publish({ type: 'system.notice', level: 'info', text: 'while-disabled' });

  await new Promise((resolve) => setTimeout(resolve, 150));
  let files: string[] = [];
  try { files = await fs.readdir(logDir); } catch { /* disabled flush keeps the directory absent */ }
  assert.equal(files.length, 0, 'the periodic flush must honor the disabled setting');

  liveSettings.eventLog = true;
  bus.publish({ type: 'system.notice', level: 'info', text: 'after-enable' });
  await bus.close();

  files = await fs.readdir(logDir);
  const content = await fs.readFile(path.join(logDir, files[0]), 'utf8');
  const texts = content.trim().split('\n').map((line) => JSON.parse(line).payload?.text);
  assert.deepEqual(texts, ['before-disable', 'after-enable']);
});
