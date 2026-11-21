import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TRPCError } from '@trpc/server';
import { createAppRouter } from '../../../src/domain/ui-service/app-router.js';
import { createCallerFactory } from '../../../src/domain/ui-service/trpc.js';
import { createUiService } from '../../../src/domain/ui-service/ui-service.js';
import { listRemoteDirectory, type DeviceListDeps } from '../../../src/domain/remote/device-list.js';
import { RecentPathsRepo, RECENT_PATHS_LIMIT } from '../../../src/store/recent-paths-repo.js';
import { makeUiDeps, type UiDepsOverrides } from './ui-deps-fixture.js';

let tmp = '';

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-fs-browse-'));
  await fs.mkdir(path.join(tmp, 'zeta'));
  await fs.mkdir(path.join(tmp, 'alpha'));
  await fs.mkdir(path.join(tmp, '.git'));
  await fs.writeFile(path.join(tmp, 'notes.md'), '');
  await fs.symlink(path.join(tmp, 'alpha'), path.join(tmp, 'linked'));
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function callerWith(overrides: UiDepsOverrides = {}) {
  const service = createUiService(makeUiDeps(overrides));
  return createCallerFactory(createAppRouter(service))({});
}

async function rejectsWith(promise: Promise<unknown>, code: TRPCError['code'], text: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof TRPCError);
    assert.equal(error.code, code);
    assert.match(error.message, text);
    return true;
  });
}

/** A device table plus a client that answers `list` from a canned map. */
function fakeDevices(answers: Record<string, unknown>, capabilities = ['file-stream', 'fs-list']): DeviceListDeps & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    getOnlineDevices: () => [{ device: 'atlas', platform: 'linux', capabilities }],
    sendCommand: async (_device, command) => {
      sent.push(command.params);
      const answer = answers[command.params.path];
      if (answer instanceof Error) throw answer;
      if (!answer) throw new Error(`Directory not found: ${command.params.path}`);
      return answer;
    },
  };
}

test('fs.list on the server host: folders first, dot-entries hidden unless asked, links as their target', async () => {
  const caller = callerWith();
  const listing = await caller.fs.list({ path: tmp });
  assert.equal(listing.device, undefined);
  assert.equal(listing.path, tmp);
  assert.equal(listing.parent, path.dirname(tmp));
  assert.equal(listing.truncated, false);
  assert.deepEqual(listing.entries, [
    { name: 'alpha', kind: 'dir' }, { name: 'linked', kind: 'dir' }, { name: 'zeta', kind: 'dir' },
    { name: 'notes.md', kind: 'file' },
  ]);
  const all = await caller.fs.list({ path: tmp, showHidden: true });
  assert.deepEqual(all.entries.map(e => e.name), ['alpha', 'linked', 'zeta', '.git', 'notes.md']);
  assert.equal((await caller.fs.list({ path: '~' })).path, os.homedir());
  assert.equal((await caller.fs.list({ path: '/' })).parent, null);
});

test('fs.list on the server host names a missing folder, a file and a relative path', async () => {
  const caller = callerWith();
  await rejectsWith(caller.fs.list({ path: path.join(tmp, 'missing') }), 'NOT_FOUND', /missing/);
  await rejectsWith(caller.fs.list({ path: path.join(tmp, 'notes.md') }), 'NOT_FOUND', /notes\.md/);
  await rejectsWith(caller.fs.list({ path: 'relative/dir' }), 'BAD_REQUEST', /relative\/dir/);
});

test('fs.list on a device goes through its client and returns the device listing', async () => {
  const devices = fakeDevices({
    '~/data': { path: '/home/atlas/data', parent: '/home/atlas', entries: [{ name: 'nimbus', kind: 'dir' }], truncated: false },
  });
  const caller = callerWith({ clientRegistry: { listDirectory: (d, p) => listRemoteDirectory(d, p, devices) } });
  const listing = await caller.fs.list({ device: 'atlas', path: '~/data' });
  assert.deepEqual(listing, {
    device: 'atlas', path: '/home/atlas/data', parent: '/home/atlas', entries: [{ name: 'nimbus', kind: 'dir' }], truncated: false,
  });
  assert.deepEqual(devices.sent, [{ path: '~/data', showHidden: false }]);
  await rejectsWith(caller.fs.list({ device: 'atlas', path: '/nope' }), 'NOT_FOUND', /\/nope/);
});

test('fs.list on a device that is offline or runs an older client fails with a clear error', async () => {
  const offline = callerWith({ clientRegistry: { listDirectory: (d, p) => listRemoteDirectory(d, p, fakeDevices({})) } });
  await rejectsWith(offline.fs.list({ device: 'orchard', path: '/' }), 'BAD_REQUEST', /orchard/);

  const old = fakeDevices({}, ['file-stream', 'rg']);
  const outdated = callerWith({ clientRegistry: { listDirectory: (d, p) => listRemoteDirectory(d, p, old) } });
  await rejectsWith(outdated.fs.list({ device: 'atlas', path: '/' }), 'BAD_REQUEST', /atlas/);
  assert.deepEqual(old.sent, [], 'an old client is never sent a command it cannot answer');
});

test('fs.touchRecent keeps the newest pick first, once, up to the limit', async () => {
  const recentPaths = new RecentPathsRepo(path.join(tmp, 'ui', 'recent-paths.json'));
  const caller = callerWith({ recentPaths });
  await caller.fs.touchRecent({ path: '/srv/orchard', kind: 'dir' });
  await caller.fs.touchRecent({ device: 'atlas', path: '/data/nimbus', kind: 'dir' });
  const after = await caller.fs.touchRecent({ path: '/srv/orchard', kind: 'dir' });
  assert.deepEqual(after.map(r => [r.device ?? null, r.path]), [[null, '/srv/orchard'], ['atlas', '/data/nimbus']]);
  assert.deepEqual(await caller.fs.recent({}), after);

  for (let i = 0; i < RECENT_PATHS_LIMIT + 5; i++) await recentPaths.touch({ path: `/tmp/p${i}`, kind: 'file' });
  const full = await caller.fs.recent({});
  assert.equal(full.length, RECENT_PATHS_LIMIT);
  assert.equal(full[0].path, `/tmp/p${RECENT_PATHS_LIMIT + 4}`);
});
