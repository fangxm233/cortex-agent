import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  draftStorageKey,
  parseDraft,
  serializeDraft,
  mergeDraftPrefill,
  mergeRestoredDraft,
  withDraftRef,
  loadDraftClean,
  saveDraftClean,
  loadDraftAllowedPaths,
  saveDraftAllowedPaths,
  DRAFT_KEY_PREFIX,
  type ComposerDraft,
} from './composer-draft';
import type { AttachmentMeta } from '@/features/attachments/types';
import { withSessionRefs } from './session-ref';
import { quoteMessage } from '@/features/session/transcript/message-quote';

const REF_A = { sessionId: 'aaaa1111-0000-4000-8000-000000000001', title: 'Plan A' };
const REF_B = { sessionId: 'bbbb2222-0000-4000-8000-000000000002', title: 'Plan B' };

const meta = (name: string): AttachmentMeta => ({
  name,
  path: `workspace/attachments/sess-1/${name}`,
  size: 123,
  mimeType: 'image/png',
  type: 'image',
});

describe('draft clean choice', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stubStorage = () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    } });
    return store;
  };

  it('is kept per project draft, apart from its text, and turning it off removes it', () => {
    const store = stubStorage();
    const atlas = draftStorageKey({ isDraft: true, projectId: 'atlas' });
    const orchard = draftStorageKey({ isDraft: true, projectId: 'orchard' });
    saveDraftClean(atlas, true);
    expect(loadDraftClean(atlas)).toBe(true);
    expect(loadDraftClean(orchard)).toBe(false);
    expect(store.has(atlas!)).toBe(false);
    saveDraftClean(atlas, false);
    expect(loadDraftClean(atlas)).toBe(false);
    expect(store.size).toBe(0);
  });

  it('keeps the clean draft\'s authorized paths until clean is turned off', () => {
    const store = stubStorage();
    const atlas = draftStorageKey({ isDraft: true, projectId: 'atlas' });
    const paths = [{ path: '/srv/orchard', write: true }, { device: 'gpu-box', path: '/data', write: false }];
    saveDraftClean(atlas, true);
    saveDraftAllowedPaths(atlas, paths);
    expect(loadDraftAllowedPaths(atlas)).toEqual(paths);
    expect(loadDraftAllowedPaths(draftStorageKey({ isDraft: true, projectId: 'orchard' }))).toEqual([]);
    saveDraftClean(atlas, false);
    expect(loadDraftAllowedPaths(atlas)).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('never applies to a running session', () => {
    const store = stubStorage();
    const session = draftStorageKey({ isDraft: false, sessionId: 's1' });
    saveDraftClean(session, true);
    saveDraftClean(null, true);
    expect(store.size).toBe(0);
    expect(loadDraftClean(session)).toBe(false);
  });
});

describe('draftStorageKey', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('keys a real session by its session id', () => {
    expect(draftStorageKey({ isDraft: false, sessionId: 'abc' })).toBe(`${DRAFT_KEY_PREFIX}session.abc`);
  });
  it('keys a new-session draft per project', () => {
    expect(draftStorageKey({ isDraft: true, projectId: 'cortex-self' })).toBe(`${DRAFT_KEY_PREFIX}new.local.cortex-self`);
  });
  it('falls back to general for a draft with no project', () => {
    expect(draftStorageKey({ isDraft: true })).toBe(`${DRAFT_KEY_PREFIX}new.local.general`);
  });
  it('isolates native server drafts without keying them to credentials', () => {
    const scope = { isDraft: true, projectId: 'general' };
    const local = draftStorageKey(scope);
    vi.stubGlobal('__CORTEX_DESKTOP_CONFIG', { serverUrl: 'https://one.example', token: 'first-token' });
    const first = draftStorageKey(scope);
    vi.stubGlobal('__CORTEX_DESKTOP_CONFIG', { serverUrl: 'https://two.example', token: 'second-token' });
    const second = draftStorageKey(scope);
    expect(first).not.toBe(second);
    expect(first).not.toBe(local);
    vi.stubGlobal('__CORTEX_DESKTOP_CONFIG', { serverUrl: 'https://one.example/', token: 'rotated-token' });
    expect(draftStorageKey(scope)).toBe(first);
    expect(first).not.toContain('first-token');
  });

  it('returns null for a non-draft with no session id (nothing stable to key on)', () => {
    expect(draftStorageKey({ isDraft: false })).toBeNull();
    expect(draftStorageKey({ isDraft: false, sessionId: '' })).toBeNull();
  });
});

describe('mergeDraftPrefill', () => {
  it('replaces draft text while preserving uploaded attachments and their draft id', () => {
    const existing: ComposerDraft = {
      text: 'old draft',
      attachments: [meta('keep.png')],
      draftUploadId: 'upload-1',
    };
    expect(mergeDraftPrefill(existing, 'private reminder')).toEqual({
      text: 'private reminder',
      attachments: [meta('keep.png')],
      draftUploadId: 'upload-1',
    });
  });

  it('creates an attachment-free draft when none exists', () => {
    expect(mergeDraftPrefill(null, 'private reminder')).toEqual({
      text: 'private reminder',
      attachments: [],
    });
  });
});

describe('mergeRestoredDraft', () => {
  it('restores a rejected send without overwriting text typed while it was pending', () => {
    expect(mergeRestoredDraft(
      { text: 'new thought', attachments: [meta('new.png')] },
      { text: 'failed message', attachments: [meta('sent.png')], draftUploadId: 'upload-1' },
    )).toEqual({
      text: 'failed message\nnew thought',
      attachments: [meta('sent.png'), meta('new.png')],
      draftUploadId: 'upload-1',
    });
  });

  it('deduplicates already-restored attachments by server path', () => {
    expect(mergeRestoredDraft(
      { text: '', attachments: [meta('same.png')], draftUploadId: 'current-upload' },
      { text: '', attachments: [meta('same.png')], draftUploadId: 'sent-upload' },
    )).toEqual({
      text: '',
      attachments: [meta('same.png')],
      draftUploadId: 'current-upload',
    });
  });
});

describe('references in drafts', () => {
  it('a restored send brings its reference block back as references', () => {
    const sent = { text: quoteMessage('they said', withSessionRefs([REF_A], 'compare')), attachments: [] };
    expect(mergeRestoredDraft({ text: 'typed since', attachments: [], refs: [REF_B, REF_A] }, sent)).toEqual({
      text: '> they said\n\ncompare\ntyped since', attachments: [], refs: [REF_A, REF_B],
    });
  });

  it('a references-only send comes back as references with no text', () => {
    const sent = { text: withSessionRefs([REF_A, REF_B], ''), attachments: [meta('a.png')] };
    expect(mergeRestoredDraft({ text: '', attachments: [] }, sent)).toEqual({
      text: '', attachments: [meta('a.png')], refs: [REF_A, REF_B],
    });
  });

  it('adds a reference once, after the ones held', () => {
    expect(withDraftRef(null, REF_A)).toEqual({ text: '', attachments: [], refs: [REF_A] });
    const held = { text: 'x', attachments: [], refs: [REF_A] };
    expect(withDraftRef(held, REF_B).refs).toEqual([REF_A, REF_B]);
    expect(withDraftRef(held, REF_A).refs).toEqual([REF_A]);
  });

  it('persists references, alone or beside text, and drops malformed ones', () => {
    const d: ComposerDraft = { text: '', attachments: [], refs: [REF_A] };
    expect(parseDraft(serializeDraft(d))).toEqual(d);
    const raw = JSON.stringify({ text: 't', attachments: [], refs: [REF_B, { title: 'no id' }, 'x', REF_B] });
    expect(parseDraft(raw)).toEqual({ text: 't', attachments: [], refs: [REF_B] });
    expect(JSON.parse(serializeDraft({ text: 't', attachments: [], refs: [] }))).not.toHaveProperty('refs');
  });
});

describe('parseDraft / serializeDraft round-trip', () => {
  it('round-trips text + attachments + draftUploadId', () => {
    const d: ComposerDraft = { text: 'hello', attachments: [meta('a.png')], draftUploadId: 'uid-1' };
    const back = parseDraft(serializeDraft(d));
    expect(back).toEqual(d);
  });
  it('omits draftUploadId when absent', () => {
    const d: ComposerDraft = { text: 'hi', attachments: [] };
    const back = parseDraft(serializeDraft(d));
    expect(back).toEqual({ text: 'hi', attachments: [] });
    expect(back && 'draftUploadId' in back).toBe(false);
  });
  it('returns null for empty / malformed / non-object input', () => {
    expect(parseDraft(null)).toBeNull();
    expect(parseDraft('')).toBeNull();
    expect(parseDraft('{ not json')).toBeNull();
    expect(parseDraft('"a string"')).toBeNull();
    expect(parseDraft(JSON.stringify({ text: '', attachments: [] }))).toBeNull();
  });
  it('drops malformed attachment entries but keeps valid ones', () => {
    const raw = JSON.stringify({ text: 't', attachments: [meta('ok.png'), { name: 'bad' }, 42, null] });
    const back = parseDraft(raw);
    expect(back?.attachments).toEqual([meta('ok.png')]);
  });
  it('coerces a missing text field to empty string', () => {
    const back = parseDraft(JSON.stringify({ attachments: [meta('a.png')] }));
    expect(back).toEqual({ text: '', attachments: [meta('a.png')] });
  });
});
