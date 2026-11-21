import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { LIST_ENTRY_CAP, listDirectory, parentOf, resolveListPath } from '../../src/dir-list.js';

async function withTmp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dir-list-'));
  try {
    await run(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

test('listDirectory puts directories first, sorts by name and hides dot-entries', async () => {
  await withTmp(async (dir) => {
    await fs.promises.mkdir(path.join(dir, 'zeta'));
    await fs.promises.mkdir(path.join(dir, 'alpha'));
    await fs.promises.mkdir(path.join(dir, '.cache'));
    await fs.promises.writeFile(path.join(dir, 'b.txt'), '');
    await fs.promises.writeFile(path.join(dir, 'a.txt'), '');
    await fs.promises.writeFile(path.join(dir, '.env'), '');

    const listing = await listDirectory({ path: dir });
    assert.equal(listing.path, dir);
    assert.equal(listing.parent, path.dirname(dir));
    assert.equal(listing.truncated, false);
    assert.deepEqual(listing.entries, [
      { name: 'alpha', kind: 'dir' }, { name: 'zeta', kind: 'dir' },
      { name: 'a.txt', kind: 'file' }, { name: 'b.txt', kind: 'file' },
    ]);

    const hidden = await listDirectory({ path: dir, showHidden: true });
    assert.deepEqual(hidden.entries.map(e => e.name), ['alpha', 'zeta', '.cache', 'a.txt', 'b.txt', '.env']);
  });
});

test('listDirectory reports a symlink as its target kind and a dangling one as a file', async () => {
  await withTmp(async (dir) => {
    await fs.promises.mkdir(path.join(dir, 'real'));
    await fs.promises.symlink(path.join(dir, 'real'), path.join(dir, 'link'));
    await fs.promises.symlink(path.join(dir, 'gone'), path.join(dir, 'dangling'));
    const listing = await listDirectory({ path: dir });
    assert.deepEqual(listing.entries, [
      { name: 'link', kind: 'dir' }, { name: 'real', kind: 'dir' }, { name: 'dangling', kind: 'file' },
    ]);
  });
});

test('listDirectory caps the entries and marks the listing truncated', async () => {
  await withTmp(async (dir) => {
    await Promise.all(Array.from({ length: LIST_ENTRY_CAP + 3 }, (_, i) => (
      fs.promises.writeFile(path.join(dir, `f${String(i).padStart(4, '0')}`), '')
    )));
    const listing = await listDirectory({ path: dir });
    assert.equal(listing.entries.length, LIST_ENTRY_CAP);
    assert.equal(listing.truncated, true);
  });
});

test('listDirectory names the failure for a missing path and for a file', async () => {
  await withTmp(async (dir) => {
    await fs.promises.writeFile(path.join(dir, 'note.txt'), '');
    await assert.rejects(listDirectory({ path: path.join(dir, 'missing') }), /Directory not found/);
    await assert.rejects(listDirectory({ path: path.join(dir, 'note.txt') }), /Not a directory/);
    await assert.rejects(listDirectory({ path: 'relative/dir' }), /must be absolute/);
  });
});

test('resolveListPath expands ~ to the target home on either path syntax', () => {
  const posix = { platform: 'linux' as const, homedir: '/home/alice' };
  assert.equal(resolveListPath('~', posix), '/home/alice');
  assert.equal(resolveListPath('~/data/../src', posix), '/home/alice/src');
  const win = { platform: 'win32' as const, homedir: 'C:\\Users\\alice' };
  assert.equal(resolveListPath('~', win), 'C:\\Users\\alice');
  assert.equal(resolveListPath('~/Documents', win), 'C:\\Users\\alice\\Documents');
});

test('resolveListPath accepts Windows drive paths in every common spelling', () => {
  const win = { platform: 'win32' as const, homedir: 'C:\\Users\\alice' };
  assert.equal(resolveListPath('D:\\work\\nimbus', win), 'D:\\work\\nimbus');
  assert.equal(resolveListPath('D:/work/nimbus', win), 'D:\\work\\nimbus');
  assert.equal(resolveListPath('/d/work', win), 'D:\\work');
  assert.equal(resolveListPath('E:', win), 'E:\\');
  assert.equal(parentOf('E:\\', win), null);
  assert.equal(parentOf('D:\\work', win), 'D:\\');
  assert.equal(parentOf('/', { platform: 'linux', homedir: '/' }), null);
});
