import { describe, expect, it } from 'vitest';
import type { FsListing, RecentPath } from '@cortex-agent/ui-contract';
import {
  applyPathEnter, applyPathPick, browseQuery, buildPathSuggestions, filterEntries, findPathTrigger,
  formatPathToken, insertPathAt, joinPath, listTarget, parsePathQuery, splitDevicePrefix,
} from './path-picker';

const LISTING: FsListing = {
  path: '/srv/orchard',
  parent: '/srv',
  truncated: false,
  entries: [
    { name: 'Notes', kind: 'dir' },
    { name: '.cache', kind: 'dir' },
    { name: 'nimbus', kind: 'dir' },
    { name: 'notes.md', kind: 'file' },
    { name: 'atlas.py', kind: 'file' },
  ],
};

const RECENT: RecentPath[] = [
  { path: '/srv/orchard/nimbus', kind: 'dir', usedAt: '2026-01-02T00:00:00Z' },
  { device: 'gpu-box', path: '/data/atlas run', kind: 'dir', usedAt: '2026-01-01T00:00:00Z' },
  { path: '/srv/orchard/notes.md', kind: 'file', usedAt: '2026-01-01T00:00:00Z' },
];

describe('findPathTrigger', () => {
  it('opens on @ at the start of the text or a line, or after whitespace', () => {
    expect(findPathTrigger('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(findPathTrigger('look at @/srv/or', 16)).toEqual({ start: 8, end: 16, query: '/srv/or' });
    expect(findPathTrigger('one\n@~/x', 8)).toEqual({ start: 4, end: 8, query: '~/x' });
  });

  it('ignores @ inside a word and a query already ended by a space', () => {
    expect(findPathTrigger('mail a@b.com', 12)).toBeNull();
    expect(findPathTrigger('@/srv done', 10)).toBeNull();
  });

  it('reads only what is before the caret', () => {
    expect(findPathTrigger('@/srv/orchard tail', 5)).toEqual({ start: 0, end: 5, query: '/srv' });
  });

  it('keeps a backtick-quoted query open across spaces until the closing backtick', () => {
    expect(findPathTrigger('@`/data/atlas r', 15)).toEqual({ start: 0, end: 15, query: '/data/atlas r' });
    expect(findPathTrigger('@`/data/atlas run`', 18)).toBeNull();
  });
});

describe('parsePathQuery', () => {
  it('reads an empty query as the roots and a bare word as a name search', () => {
    expect(parsePathQuery('')).toEqual({ kind: 'roots' });
    expect(parsePathQuery('nimbus')).toEqual({ kind: 'word', word: 'nimbus' });
  });

  it('splits a server path into the folder to list and the typed leaf', () => {
    expect(parsePathQuery('/srv/orch')).toEqual({ kind: 'dir', dir: '/srv/', leaf: 'orch' });
    expect(parsePathQuery('~/')).toEqual({ kind: 'dir', dir: '~/', leaf: '' });
    expect(parsePathQuery('~')).toEqual({ kind: 'dir', dir: '~/', leaf: '' });
  });

  it('takes a device prefix and lists that device, home when nothing follows', () => {
    expect(parsePathQuery('gpu-box:/data/at')).toEqual({ kind: 'dir', device: 'gpu-box', dir: '/data/', leaf: 'at' });
    expect(parsePathQuery('gpu-box:')).toEqual({ kind: 'dir', device: 'gpu-box', dir: '~/', leaf: '' });
    expect(parsePathQuery('gpu-box:data')).toEqual({ kind: 'dir', device: 'gpu-box', dir: '~/', leaf: 'data' });
  });

  it('treats a drive letter as a Windows path, also behind a device prefix', () => {
    expect(parsePathQuery('C:\\Users\\Ad')).toEqual({ kind: 'dir', dir: 'C:\\Users\\', leaf: 'Ad' });
    expect(parsePathQuery('C:')).toEqual({ kind: 'dir', dir: 'C:/', leaf: '' });
    expect(parsePathQuery('desk:D:/proj')).toEqual({ kind: 'dir', device: 'desk', dir: 'D:/', leaf: 'proj' });
  });
});

describe('listTarget and browseQuery', () => {
  it('always asks for hidden entries', () => {
    expect(listTarget({ kind: 'dir', dir: '/srv/', leaf: 'no' })).toEqual({ path: '/srv/', showHidden: true });
    expect(listTarget({ kind: 'dir', device: 'gpu-box', dir: '~/', leaf: '.c' }))
      .toEqual({ device: 'gpu-box', path: '~/', showHidden: true });
    expect(listTarget({ kind: 'word', word: 'x' })).toBeNull();
  });

  it('reads the browser input as a path on the chosen device', () => {
    expect(browseQuery('gpu-box', '/data/')).toEqual({ kind: 'dir', device: 'gpu-box', dir: '/data/', leaf: '' });
    expect(browseQuery(undefined, 'proj')).toEqual({ kind: 'dir', dir: '~/', leaf: 'proj' });
    expect(splitDevicePrefix('gpu-box:/data')).toEqual({ device: 'gpu-box', rest: '/data' });
    expect(splitDevicePrefix('C:/data')).toBeNull();
  });
});

describe('filterEntries', () => {
  it('matches the leaf as a case-insensitive prefix, folders first', () => {
    expect(filterEntries(LISTING.entries, 'no').map((entry) => entry.name)).toEqual(['Notes', 'notes.md']);
    expect(filterEntries(LISTING.entries, '').map((entry) => entry.name))
      .toEqual(['Notes', '.cache', 'nimbus', 'notes.md', 'atlas.py']);
  });

  it('keeps dot-entries in the list and matches them by a leading dot', () => {
    expect(filterEntries(LISTING.entries, '.').map((entry) => entry.name)).toEqual(['.cache']);
  });
});

describe('formatting', () => {
  it('joins with the folder separator in use', () => {
    expect(joinPath('/srv/', 'a')).toBe('/srv/a');
    expect(joinPath('/srv', 'a')).toBe('/srv/a');
    expect(joinPath('C:\\Users', 'a')).toBe('C:\\Users\\a');
  });

  it('writes a device path as device:path and backticks a path with spaces', () => {
    expect(formatPathToken({ path: '/srv/orchard' })).toBe('/srv/orchard');
    expect(formatPathToken({ device: 'gpu-box', path: '/data/x' })).toBe('gpu-box:/data/x');
    expect(formatPathToken({ device: 'gpu-box', path: '/data/atlas run' })).toBe('`gpu-box:/data/atlas run`');
  });

  it('replaces the @query with the path and a trailing space, caret after it', () => {
    const trigger = findPathTrigger('see @/srv/or now', 12)!;
    expect(applyPathPick('see @/srv/or now', trigger, { path: '/srv/orchard', kind: 'dir' }))
      .toEqual({ text: 'see /srv/orchard now', caret: 17 });
    const end = findPathTrigger('@/srv/or', 8)!;
    expect(applyPathPick('@/srv/or', end, { path: '/srv/orchard', kind: 'dir' }))
      .toEqual({ text: '/srv/orchard ', caret: 13 });
  });

  it('puts a browsed path at the caret, spaced from the words around it', () => {
    const picked = { path: '/srv/orchard', kind: 'dir' as const };
    expect(insertPathAt('', 0, picked)).toEqual({ text: '/srv/orchard ', caret: 13 });
    expect(insertPathAt('read this', 9, picked)).toEqual({ text: 'read this /srv/orchard ', caret: 23 });
    expect(insertPathAt('read  now', 5, picked)).toEqual({ text: 'read /srv/orchard now', caret: 18 });
  });

  it('completes into a folder by rewriting the query, quoting it once it has spaces', () => {
    const trigger = findPathTrigger('@gpu-box:/data/at', 17)!;
    expect(applyPathEnter('@gpu-box:/data/at', trigger, 'gpu-box:/data/atlas run/'))
      .toEqual({ text: '@`gpu-box:/data/atlas run/', caret: 26 });
    expect(applyPathEnter('@~', findPathTrigger('@~', 2)!, '~/nimbus/')).toEqual({ text: '@~/nimbus/', caret: 10 });
  });
});

describe('buildPathSuggestions', () => {
  const data = { recent: RECENT, devices: ['gpu-box', 'lab-pc'], listing: null };

  it('lists every entry of a large folder, dot-entries at the end included', () => {
    const entries = [
      ...Array.from({ length: 60 }, (_, i) => ({ name: `proj-${String(i).padStart(2, '0')}`, kind: 'dir' as const })),
      { name: '.config', kind: 'dir' as const },
    ];
    const listing: FsListing = { path: '/home/orchard', parent: '/home', truncated: false, entries };
    const rows = buildPathSuggestions({ kind: 'dir', dir: '~/', leaf: '' }, { ...data, listing });
    expect(rows.filter((row) => row.kind === 'dir').map((row) => row.label)).toContain('.config');
    expect(rows.filter((row) => row.kind === 'dir')).toHaveLength(61);
  });

  it('offers recents then the server home and each online device for an empty query', () => {
    const rows = buildPathSuggestions({ kind: 'roots' }, data);
    expect(rows.map((row) => [row.kind, row.label, row.enter ?? null])).toEqual([
      ['dir', 'nimbus', '/srv/orchard/nimbus/'],
      ['dir', 'atlas run', 'gpu-box:/data/atlas run/'],
      ['file', 'notes.md', null],
      ['device', '~', '~/'],
      ['device', 'gpu-box:~', 'gpu-box:~/'],
      ['device', 'lab-pc:~', 'lab-pc:~/'],
    ]);
    expect(rows[1]).toMatchObject({ detail: 'gpu-box:/data/atlas run', pick: { device: 'gpu-box', path: '/data/atlas run', kind: 'dir' } });
    expect(rows[3]).toMatchObject({ host: true });
    expect(rows[3].pick).toBeUndefined();
    expect(rows[4].host).toBeUndefined();
  });

  it('matches a bare word against recent names and device names only', () => {
    const rows = buildPathSuggestions({ kind: 'word', word: 'AT' }, data);
    expect(rows.map((row) => row.label)).toEqual(['atlas run']);
    expect(buildPathSuggestions({ kind: 'word', word: 'lab' }, data).map((row) => row.label)).toEqual(['lab-pc:~']);
  });

  it('lists the filtered folder with absolute picks and typed-form completions', () => {
    const rows = buildPathSuggestions({ kind: 'dir', dir: '~/', leaf: 'n' }, { ...data, listing: { ...LISTING } });
    expect(rows.map((row) => row.label)).toEqual(['Notes', 'nimbus', 'notes.md']);
    expect(rows[1]).toMatchObject({ pick: { path: '/srv/orchard/nimbus', kind: 'dir' }, enter: '~/nimbus/' });
    expect(rows[2].enter).toBeUndefined();
  });

  it('ends an unfiltered folder with a row for the folder itself', () => {
    const listing = { ...LISTING, device: 'gpu-box' };
    const rows = buildPathSuggestions({ kind: 'dir', device: 'gpu-box', dir: '/srv/orchard/', leaf: '' }, { ...data, listing });
    expect(rows.at(-1)).toMatchObject({ kind: 'folder', label: 'gpu-box:/srv/orchard', pick: { device: 'gpu-box', path: '/srv/orchard', kind: 'dir' } });
    expect(rows[0].enter).toBe('gpu-box:/srv/orchard/Notes/');
  });

});
