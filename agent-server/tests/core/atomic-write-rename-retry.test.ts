import { test } from 'vitest';
import assert from 'node:assert/strict';
import { renameRetryingOnWindows } from '../../src/core/atomic-write.js';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation failed, rename 'a' -> 'b'`), { code });
}

/** A rename that throws the given codes in turn, then succeeds. */
function flakyRename(codes: string[]): { rename: (from: string, to: string) => void; calls: () => number } {
  let calls = 0;
  return {
    rename: () => {
      const code = codes[calls++];
      if (code) throw errno(code);
    },
    calls: () => calls,
  };
}

test('win32: a rename held by another handle succeeds once the hold is released', async () => {
  const flaky = flakyRename(['EPERM', 'EBUSY']);
  await renameRetryingOnWindows('a', 'b', flaky.rename, 'win32');
  assert.equal(flaky.calls(), 3);
});

test('win32: a hold that outlasts every retry rethrows the last error', async () => {
  const flaky = flakyRename(Array(10).fill('EACCES'));
  await assert.rejects(renameRetryingOnWindows('a', 'b', flaky.rename, 'win32'), { code: 'EACCES' });
  assert.equal(flaky.calls(), 5);
});

test('win32: a non-transient failure is not retried', async () => {
  const flaky = flakyRename(['ENOENT']);
  await assert.rejects(renameRetryingOnWindows('a', 'b', flaky.rename, 'win32'), { code: 'ENOENT' });
  assert.equal(flaky.calls(), 1);
});

test('other platforms rename once and surface EPERM as is', async () => {
  const flaky = flakyRename(['EPERM']);
  await assert.rejects(renameRetryingOnWindows('a', 'b', flaky.rename, 'linux'), { code: 'EPERM' });
  assert.equal(flaky.calls(), 1);
});
