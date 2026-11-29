import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  RESEND_WINDOW_MS,
  ResultOutbox,
  UNDELIVERED_TTL_MS,
  type OutboxSocket,
} from '../../src/result-outbox.js';
import type { ResultFrame } from '../../src/protocol.js';

class FakeSocket implements OutboxSocket {
  readyState = 1;
  sent: ResultFrame[] = [];
  failNext = false;
  send(data: string, cb?: (err?: Error) => void): void {
    if (this.failNext) {
      this.failNext = false;
      cb?.(new Error('write after end'));
      return;
    }
    this.sent.push(JSON.parse(data));
    cb?.();
  }
}

function result(commandId: string): ResultFrame {
  return { type: 'result', commandId, success: true, data: { stdout: commandId } };
}

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

describe('ResultOutbox', () => {
  it('sends a finished result on an open socket and forgets the command', () => {
    const outbox = new ResultOutbox();
    const socket = new FakeSocket();
    outbox.begin('a');
    assert.deepEqual(outbox.pendingIds(), ['a']);

    outbox.deliver(result('a'), socket);

    assert.deepEqual(socket.sent.map((f) => f.commandId), ['a']);
    assert.deepEqual(outbox.pendingIds(), []);
  });

  it('keeps a result finished while offline and sends it after the next hello', () => {
    const outbox = new ResultOutbox();
    outbox.begin('a');
    outbox.deliver(result('a'), null);
    assert.deepEqual(outbox.pendingIds(), ['a']);

    const socket = new FakeSocket();
    outbox.flush(socket);

    assert.deepEqual(socket.sent.map((f) => f.commandId), ['a']);
    assert.deepEqual(outbox.pendingIds(), []);
  });

  it('keeps a result when the socket is no longer open or the write fails', () => {
    const outbox = new ResultOutbox();
    const closing = new FakeSocket();
    closing.readyState = 2;
    outbox.deliver(result('a'), closing);
    const failing = new FakeSocket();
    failing.failNext = true;
    outbox.deliver(result('b'), failing);

    assert.deepEqual(outbox.pendingIds().sort(), ['a', 'b']);
  });

  it('sends again what went out shortly before its socket closed', () => {
    const time = clock();
    const outbox = new ResultOutbox(time.now);
    const socket = new FakeSocket();
    outbox.deliver(result('old'), socket);
    time.advance(RESEND_WINDOW_MS + 1);
    outbox.deliver(result('recent'), socket);

    outbox.socketClosed(socket);

    assert.deepEqual(outbox.pendingIds(), ['recent']);
    const next = new FakeSocket();
    outbox.flush(next);
    assert.deepEqual(next.sent.map((f) => f.commandId), ['recent']);
  });

  it('drops results nobody collected within the TTL', () => {
    const time = clock();
    const outbox = new ResultOutbox(time.now);
    outbox.deliver(result('stale'), null);
    time.advance(UNDELIVERED_TTL_MS + 1);
    outbox.deliver(result('fresh'), null);

    assert.deepEqual(outbox.pendingIds(), ['fresh']);
  });

  it('reports running commands alongside undelivered results', () => {
    const outbox = new ResultOutbox();
    outbox.begin('running');
    outbox.begin('done');
    outbox.deliver(result('done'), null);

    assert.deepEqual(outbox.pendingIds().sort(), ['done', 'running']);
  });
});
