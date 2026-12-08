import { readDesktopConfig } from '@/lib/desktop-config';
import type { AllowedPath } from '@cortex-agent/ui-contract';
import type { AttachmentMeta } from '@/features/attachments/types';
import { mergeSessionRefs, splitSessionRefs, type SessionRef } from './session-ref';

/** A persisted composer draft. `draftUploadId` is only set for a new-session (draft-mode) composer,
 *  where uploaded files land under attachments/<draftUploadId>/ before the session exists — it must
 *  round-trip so restored attachment paths keep resolving and the send-time dir move targets the
 *  same source directory. */
export interface ComposerDraft {
  text: string;
  attachments: AttachmentMeta[];
  draftUploadId?: string;
  /** Conversations the next message references (see session-ref); absent when there are none. */
  refs?: SessionRef[];
}

export const DRAFT_KEY_PREFIX = 'cortex.composerDraft.';

/** The localStorage key for a composer scope, or null when there is nothing stable to key on.
 *  A new-session draft keys per server and project; a real
 *  session keys by its session id. */
export function draftStorageKey(scope: {
  isDraft: boolean;
  sessionId?: string | null;
  projectId?: string | null;
}): string | null {
  if (scope.isDraft) {
    const serverUrl = readDesktopConfig()?.serverUrl;
    const server = serverUrl ? encodeURIComponent(serverUrl.replace(/\/+$/, '')) : 'local';
    return `${DRAFT_KEY_PREFIX}new.${server}.${scope.projectId ?? 'general'}`;
  }
  if (scope.sessionId) return `${DRAFT_KEY_PREFIX}session.${scope.sessionId}`;
  return null;
}

/** A draft carries nothing worth persisting when it has no text, attachments or references. */
export function isDraftEmpty(d: ComposerDraft | null | undefined): boolean {
  if (!d) return true;
  return d.text.trim().length === 0 && d.attachments.length === 0 && !d.refs?.length;
}

function isSessionRef(value: unknown): value is SessionRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return typeof ref.sessionId === 'string' && ref.sessionId.length > 0 && typeof ref.title === 'string';
}

/** `refs` as a draft field: omitted when empty. */
function refsField(refs: SessionRef[] | undefined): { refs?: SessionRef[] } {
  return refs?.length ? { refs } : {};
}

function isAttachmentMeta(m: unknown): m is AttachmentMeta {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  return (
    typeof o.name === 'string' &&
    typeof o.path === 'string' &&
    typeof o.size === 'number' &&
    typeof o.mimeType === 'string' &&
    (o.type === 'image' || o.type === 'video' || o.type === 'file')
  );
}

/** Parse a stored JSON string into a validated draft (null when absent / malformed / empty). Pure —
 *  testable without a DOM. Drops any attachment entry that is not a well-formed AttachmentMeta. */
export function parseDraft(raw: string | null | undefined): ComposerDraft | null {
  if (!raw) return null;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const rec = o as Record<string, unknown>;
  const text = typeof rec.text === 'string' ? rec.text : '';
  const attachments = Array.isArray(rec.attachments) ? rec.attachments.filter(isAttachmentMeta) : [];
  const draftUploadId = typeof rec.draftUploadId === 'string' ? rec.draftUploadId : undefined;
  const refs = Array.isArray(rec.refs) ? mergeSessionRefs(rec.refs.filter(isSessionRef), []) : [];
  const draft: ComposerDraft = { text, attachments, ...(draftUploadId ? { draftUploadId } : {}), ...refsField(refs) };
  return isDraftEmpty(draft) ? null : draft;
}

/** Serialize a draft for storage (only the persisted fields). */
export function serializeDraft(d: ComposerDraft): string {
  return JSON.stringify({
    text: d.text,
    attachments: d.attachments,
    ...(d.draftUploadId ? { draftUploadId: d.draftUploadId } : {}),
    ...refsField(d.refs),
  });
}

function storage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Load the persisted draft for a key (null when none / no key / no storage). */
export function loadDraft(key: string | null): ComposerDraft | null {
  if (!key) return null;
  const s = storage();
  if (!s) return null;
  try {
    return parseDraft(s.getItem(key));
  } catch {
    return null;
  }
}

/** Persist a draft for a key. An empty draft removes the entry (no stale empty keys accumulate). */
export function saveDraft(key: string | null, d: ComposerDraft): void {
  if (!key) return;
  const s = storage();
  if (!s) return;
  try {
    if (isDraftEmpty(d)) {
      s.removeItem(key);
      return;
    }
    s.setItem(key, serializeDraft(d));
  } catch {
    // quota exceeded / private mode — best-effort, drop silently.
  }
}

/** Replace only the text of a project draft; existing uploaded attachments remain attached. */
export function mergeDraftPrefill(existing: ComposerDraft | null, text: string): ComposerDraft {
  return {
    text,
    attachments: existing?.attachments ?? [],
    ...(existing?.draftUploadId ? { draftUploadId: existing.draftUploadId } : {}),
    ...refsField(existing?.refs),
  };
}

/** Restore a rejected send without discarding content entered while its mutation was pending. The
 *  sent text's reference block comes back as references, ahead of the ones already in the draft. */
export function mergeRestoredDraft(current: ComposerDraft, sent: ComposerDraft): ComposerDraft {
  const { body, refs: sentRefs } = splitSessionRefs(sent.text);
  const text = [body, current.text].filter((value) => value.length > 0).join('\n');
  const attachments = [...sent.attachments, ...current.attachments]
    .filter((attachment, index, all) => all.findIndex((item) => item.path === attachment.path) === index);
  const draftUploadId = current.draftUploadId ?? sent.draftUploadId;
  const refs = mergeSessionRefs([...sentRefs, ...(sent.refs ?? [])], current.refs ?? []);
  return { text, attachments, ...(draftUploadId ? { draftUploadId } : {}), ...refsField(refs) };
}

/** `draft` with one more referenced conversation, after the ones it holds (capped). */
export function withDraftRef(draft: ComposerDraft | null, ref: SessionRef): ComposerDraft {
  const base = draft ?? { text: '', attachments: [] };
  return { ...base, ...refsField(mergeSessionRefs(base.refs ?? [], [ref])) };
}

/** Seed a project's new-session draft without sending or creating a session. */
export function prefillProjectDraft(projectId: string, text: string): void {
  const key = draftStorageKey({ isDraft: true, projectId });
  saveDraft(key, mergeDraftPrefill(loadDraft(key), text));
}

const CLEAN_KEY_PREFIX = 'cortex.composerDraftClean.';
const PATHS_KEY_PREFIX = 'cortex.composerDraftPaths.';

/** A new-session draft keeps its clean choice (and that choice's authorized paths) beside its
 *  text, under the same scope. */
function draftScopedKey(prefix: string, draftKey: string | null): string | null {
  if (!draftKey?.startsWith(`${DRAFT_KEY_PREFIX}new.`)) return null;
  return prefix + draftKey.slice(DRAFT_KEY_PREFIX.length);
}

function draftCleanKey(draftKey: string | null): string | null {
  return draftScopedKey(CLEAN_KEY_PREFIX, draftKey);
}

function isAllowedPath(value: unknown): value is AllowedPath {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.path === 'string' && typeof item.write === 'boolean'
    && (item.device === undefined || typeof item.device === 'string');
}

export function loadDraftAllowedPaths(draftKey: string | null): AllowedPath[] {
  const key = draftScopedKey(PATHS_KEY_PREFIX, draftKey);
  try {
    const parsed: unknown = key ? JSON.parse(storage()?.getItem(key) ?? '[]') : [];
    return Array.isArray(parsed) ? parsed.filter(isAllowedPath) : [];
  } catch {
    return [];
  }
}

/** Remember a clean draft's authorized paths; an empty list removes them. */
export function saveDraftAllowedPaths(draftKey: string | null, paths: AllowedPath[]): void {
  const key = draftScopedKey(PATHS_KEY_PREFIX, draftKey);
  const s = key ? storage() : null;
  if (!key || !s) return;
  try {
    if (paths.length > 0) s.setItem(key, JSON.stringify(paths));
    else s.removeItem(key);
  } catch {
    // best-effort, like the draft text
  }
}

export function loadDraftClean(draftKey: string | null): boolean {
  const key = draftCleanKey(draftKey);
  if (!key) return false;
  try {
    return storage()?.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** Remember a draft's clean choice; off removes it and its paths, as does the session the draft
 *  creates. */
export function saveDraftClean(draftKey: string | null, on: boolean): void {
  const key = draftCleanKey(draftKey);
  const s = key ? storage() : null;
  if (!key || !s) return;
  if (!on) saveDraftAllowedPaths(draftKey, []);
  try {
    if (on) s.setItem(key, '1');
    else s.removeItem(key);
  } catch {
    // best-effort, like the draft text
  }
}

/** Remove the persisted draft for a key (called on successful send). */
export function clearDraft(key: string | null): void {
  if (!key) return;
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(key);
  } catch {
    // ignore
  }
}
