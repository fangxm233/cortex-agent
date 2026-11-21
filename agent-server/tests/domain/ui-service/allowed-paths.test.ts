import { afterAll, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TRPCError } from '@trpc/server';
import { createAppRouter } from '../../../src/domain/ui-service/app-router.js';
import { createCallerFactory } from '../../../src/domain/ui-service/trpc.js';
import { createUiService } from '../../../src/domain/ui-service/ui-service.js';
import type { AllowedPath } from '../../../src/core/types/allowed-path.js';
import { makeUiDeps, type UiDepsOverrides } from './ui-deps-fixture.js';

let tmp = '';

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-allowed-paths-'));
  await fs.mkdir(path.join(tmp, 'orchard'));
  await fs.writeFile(path.join(tmp, 'brief.md'), '');
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const CLEAN = { sessionId: 's1', channel: 'web:s1', clean: true, workspaceDir: '/ws/s1' };

/** A device `atlas` whose client lists a fixed tree under /data. */
function atlasListing(dir: string) {
  const tree: Record<string, Array<{ name: string; kind: 'dir' | 'file' }>> = {
    '/data': [{ name: 'nimbus', kind: 'dir' }, { name: 'readme.txt', kind: 'file' }],
    '~': [{ name: 'notes', kind: 'dir' }],
  };
  const resolved = dir === '~' ? '/home/atlas' : dir;
  const entries = tree[dir];
  if (!entries) return Promise.reject(Object.assign(new Error(`Folder not found: ${dir}`), { code: 'not-found' }));
  return Promise.resolve({ path: resolved, parent: '/', entries, truncated: false });
}

function setup(session: Record<string, unknown> | null = CLEAN, extra: UiDepsOverrides = {}) {
  const setAllowedPaths = vi.fn(async (_id: string, list: AllowedPath[]) => ({ ...session, allowedPaths: list }));
  const listDirectory = vi.fn(async (_device: string, params: { path: string }) => atlasListing(params.path));
  const deps = makeUiDeps({
    sessionStore: { getById: async () => session as any, setAllowedPaths: setAllowedPaths as any },
    clientRegistry: {
      getOnlineDevices: () => [{ device: 'atlas', platform: 'linux', connectedAt: new Date(), lastHeartbeat: new Date(), capabilities: ['fs-list'] }],
      listDirectory,
    },
    ...extra,
  });
  const caller = createCallerFactory(createAppRouter(createUiService(deps)))({});
  return { caller, setAllowedPaths, listDirectory };
}

async function rejectsWith(promise: Promise<unknown>, code: TRPCError['code']): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof TRPCError && error.code === code);
}

test('setAllowedPaths stores checked paths: absolute, deduplicated, remote ones resolved by their device', async () => {
  const { caller, setAllowedPaths } = setup();
  const result = await caller.sessions.setAllowedPaths({
    sessionId: 's1',
    allowedPaths: [
      { path: path.join(tmp, 'orchard'), write: true },
      { path: path.join(tmp, 'brief.md'), write: false },
      { path: path.join(tmp, 'orchard'), write: false },
      { device: 'atlas', path: '/data/nimbus', write: false },
      { device: 'atlas', path: '~/notes', write: true },
    ],
  });
  const expected = [
    { path: path.join(tmp, 'orchard'), write: true },
    { path: path.join(tmp, 'brief.md'), write: false },
    { device: 'atlas', path: '/data/nimbus', write: false },
    { device: 'atlas', path: '/home/atlas/notes', write: true },
  ];
  assert.deepEqual(result, { sessionId: 's1', allowedPaths: expected });
  assert.deepEqual(setAllowedPaths.mock.calls, [['s1', expected]]);
});

test('setAllowedPaths refuses a missing path and leaves the list alone', async () => {
  const { caller, setAllowedPaths } = setup();
  await rejectsWith(caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [{ path: path.join(tmp, 'gone'), write: true }] }), 'NOT_FOUND');
  await rejectsWith(caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [{ device: 'atlas', path: '/data/missing', write: true }] }), 'NOT_FOUND');
  await rejectsWith(caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [{ device: 'atlas', path: '/nowhere/x', write: true }] }), 'NOT_FOUND');
  await rejectsWith(caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [{ path: 'relative', write: true }] }), 'BAD_REQUEST');
  assert.equal(setAllowedPaths.mock.calls.length, 0);
});

test('setAllowedPaths keeps paths already on the list without checking them again', async () => {
  const kept = { device: 'atlas', path: '/data/retired', write: true };
  const { caller, listDirectory } = setup({ ...CLEAN, allowedPaths: [kept] });
  const result = await caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [{ ...kept, write: false }] });
  assert.deepEqual(result.allowedPaths, [{ ...kept, write: false }]);
  assert.equal(listDirectory.mock.calls.length, 0);
});

test('setAllowedPaths is only for clean sessions that exist', async () => {
  await rejectsWith(setup({ sessionId: 's1', channel: 'web:s1' }).caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [] }), 'BAD_REQUEST');
  await rejectsWith(setup(null).caller.sessions.setAllowedPaths({ sessionId: 's1', allowedPaths: [] }), 'NOT_FOUND');
});

test('createAndSend hands a clean draft its checked paths and refuses them on a draft that is not clean', async () => {
  const createDirectSession = vi.fn(async () => ({ sessionId: 'new', channel: 'web:new' }));
  const { caller } = setup(CLEAN, { createDirectSession, sendSessionMessage: () => {} });
  const allowedPaths = [{ path: path.join(tmp, 'orchard'), write: true }];
  await caller.sessions.createAndSend({ projectId: 'general', text: 'hi', clean: true, allowedPaths });
  assert.deepEqual((createDirectSession.mock.calls[0] as unknown[])[0], {
    projectId: 'general', agentName: null, selection: undefined, clean: true, allowedPaths,
  });

  await rejectsWith(caller.sessions.createAndSend({ projectId: 'general', text: 'hi', allowedPaths }), 'BAD_REQUEST');
  await rejectsWith(caller.sessions.createAndSend({
    projectId: 'general', text: 'hi', clean: true, allowedPaths: [{ path: path.join(tmp, 'gone'), write: true }],
  }), 'NOT_FOUND');
  assert.equal(createDirectSession.mock.calls.length, 1, 'a refused draft creates no session');
});
