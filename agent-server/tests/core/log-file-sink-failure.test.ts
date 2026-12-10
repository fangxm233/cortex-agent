import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger, setProcessLogPolicy } from '../../src/core/log.js';
import { LOGS_DIR } from '../../src/core/paths.js';

const restoreFns: Array<() => void> = [];
afterEach(() => { while (restoreFns.length) restoreFns.pop()!(); });

function todayLogFile(): string {
  const d = new Date();
  const tag = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return path.join(LOGS_DIR, `server-${tag}.log`);
}

/** Collect 'uncaughtException' events for the duration of one test. */
function captureUncaught(): Error[] {
  const seen: Error[] = [];
  const listener = (error: Error): void => { seen.push(error); };
  process.on('uncaughtException', listener);
  restoreFns.push(() => process.off('uncaughtException', listener));
  return seen;
}

test('a log file that fails to open or write turns the file sink off instead of crashing', async () => {
  restoreFns.push(setProcessLogPolicy({ consoleToStderr: false, files: true, console: false }));
  // A directory at the log path fails the stream asynchronously, the way ENOSPC fails a write.
  // Another test in the shard may already have written today's log file there; replace it.
  fs.rmSync(todayLogFile(), { recursive: true, force: true });
  fs.mkdirSync(todayLogFile(), { recursive: true });
  restoreFns.push(() => fs.rmSync(todayLogFile(), { recursive: true, force: true }));
  const uncaught = captureUncaught();
  const log = createLogger('sink-test');

  log.info('first line');
  await new Promise((resolve) => setTimeout(resolve, 50));
  log.info('second line');
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(uncaught.map((e) => e.message), []);
});
