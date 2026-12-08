import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { randomUUID } from '@/lib/random-id';
import { completedAttachmentMetas } from '@/features/attachments/types';
import { useAttachmentUploads, type AttachmentUploadController } from '@/features/attachments/useAttachmentUploads';
import {
  clearDraft, draftStorageKey, loadDraft, mergeRestoredDraft, saveDraft, type ComposerDraft,
} from '@/features/session/composer/composer-draft';
import { registerComposerReferences, registerComposerRestore } from '@/features/session/composer/composer-restore';
import { mergeSessionRefs, type SessionRef } from '@/features/session/composer/session-ref';

export interface ComposerDraftScope {
  sessionId: string;
  isDraft: boolean;
  projectId: string;
  /** Bumped when another surface replaces the project draft's text (desktop prefill). */
  reloadToken?: number;
}

export interface ComposerDraftState {
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  uploads: AttachmentUploadController;
  /** Conversations the next message references; they go out as its trailing link block. */
  refs: SessionRef[];
  addRef: (ref: SessionRef) => void;
  removeRef: (sessionId: string) => void;
  /** The scope the composer is writing for right now: storage key plus external reload token. */
  identity: string;
  draftKey: string | null;
  /** What a send consumes: the text plus the finished uploads and, for a draft, their bucket. */
  snapshot: (text: string) => ComposerDraft;
  /** The send consumed the composer; its draft is gone and the uploads are reset. */
  consume: () => void;
  /** Slash commands consume only the text — attachments and references stay for the next message. */
  consumeText: () => void;
  /** Take a rejected send back. Returns false when the user has moved to another scope, where it
   *  is merged into that scope's stored draft instead. */
  restore: (sent: ComposerDraft, sentKey: string | null, sentIdentity: string) => boolean;
  /** A created session took the draft's upload bucket with it. */
  releaseDraftBucket: () => void;
}

/** Resolve a restored draft bucket before the upload controller binds, so a scope change never
 *  briefly binds a random bucket and then clears the restored metadata on the next render. */
function useDraftBucket(identity: string, isDraft: boolean, draftKey: string | null): { current: string | null } {
  const draftUploadId = useRef<string | null>(null);
  const uploadIdentity = useRef<string | null>(null);
  if (uploadIdentity.current !== identity) {
    uploadIdentity.current = identity;
    draftUploadId.current = isDraft ? (loadDraft(draftKey)?.draftUploadId ?? randomUUID()) : null;
  }
  return draftUploadId;
}

interface LiveDraft {
  text: string;
  refs: SessionRef[];
  items: AttachmentUploadController['items'];
  identity: string;
}

interface RestoreTarget {
  latest: { current: LiveDraft };
  draftUploadId: { current: string | null };
  setText: (text: string) => void;
  setRefs: (refs: SessionRef[]) => void;
  uploads: AttachmentUploadController;
}

function liveDraft(live: LiveDraft, draftUploadId: string | null): ComposerDraft {
  return {
    text: live.text,
    attachments: completedAttachmentMetas(live.items),
    ...(draftUploadId ? { draftUploadId } : {}),
    ...(live.refs.length ? { refs: live.refs } : {}),
  };
}

function restoreInto(target: RestoreTarget, sent: ComposerDraft, sentKey: string | null, sentIdentity: string): boolean {
  const stillCurrent = target.latest.current.identity === sentIdentity;
  const current = stillCurrent
    ? liveDraft(target.latest.current, target.draftUploadId.current)
    : (loadDraft(sentKey) ?? { text: '', attachments: [] });
  const restored = mergeRestoredDraft(current, sent);
  saveDraft(sentKey, restored);
  if (!stillCurrent) return false;
  if (restored.draftUploadId) target.draftUploadId.current = restored.draftUploadId;
  target.setText(restored.text);
  target.setRefs(restored.refs ?? []);
  target.uploads.mergeRestored(sent.attachments);
  return true;
}

/**
 * The composer's text, references and uploads, persisted per scope so a draft survives an app or
 * server restart. A new-session draft uploads into a bucket of its own (`draftUploadId`) until
 * createAndSend moves the files into the session it creates; that id round-trips through storage.
 */
export function useComposerDraft(scope: ComposerDraftScope): ComposerDraftState {
  const { isDraft, sessionId } = scope;
  const [text, setText] = useState('');
  const [refs, setRefs] = useState<SessionRef[]>([]);
  const draftKey = draftStorageKey({ isDraft, sessionId, projectId: scope.projectId });
  const identity = `${draftKey ?? ''}:${isDraft ? scope.reloadToken ?? 0 : 0}`;
  const draftUploadId = useDraftBucket(identity, isDraft, draftKey);
  const uploads = useAttachmentUploads({ scope: identity, bucket: isDraft ? (draftUploadId.current ?? '') : sessionId });
  const latest = useRef<LiveDraft>({ text, refs, items: uploads.items, identity });
  latest.current = { text, refs, items: uploads.items, identity };

  const withBucket = (draft: ComposerDraft): ComposerDraft => (
    isDraft && draftUploadId.current ? { ...draft, draftUploadId: draftUploadId.current } : draft
  );
  usePersistedDraft({ draftKey, identity, isDraft, text, refs, uploads, setText, setRefs, draftUploadId, withBucket });
  const restore = (sent: ComposerDraft, sentKey: string | null, sentIdentity: string): boolean => (
    restoreInto({ latest, draftUploadId, setText, setRefs, uploads }, sent, sentKey, sentIdentity)
  );
  const addRef = (ref: SessionRef): void => setRefs((prev) => mergeSessionRefs(prev, [ref]));
  useOutsideRestore(draftKey, (sent) => restore(sent, draftKey, latest.current.identity), addRef);

  return {
    text, setText, uploads, refs, addRef, identity, draftKey, restore,
    removeRef: (id) => setRefs((prev) => prev.filter((ref) => ref.sessionId !== id)),
    snapshot: (sentText) => withBucket({ text: sentText, attachments: uploads.completed }),
    consume: () => { clearDraft(draftKey); setText(''); setRefs([]); uploads.reset(); },
    consumeText: () => {
      saveDraft(draftKey, withBucket({ text: '', attachments: uploads.completed, ...(refs.length ? { refs } : {}) }));
      setText('');
    },
    releaseDraftBucket: () => { draftUploadId.current = null; },
  };
}

/** Lets a message coming back from outside the composer (an unsent message taken back to edit), or
 *  a conversation referenced from the rail, land in this scope while it is on screen. */
function useOutsideRestore(
  draftKey: string | null, restore: (sent: ComposerDraft) => void, addRef: (ref: SessionRef) => void,
): void {
  const handlers = useRef({ restore, addRef });
  handlers.current = { restore, addRef };
  useEffect(() => {
    if (!draftKey) return undefined;
    const stopRestore = registerComposerRestore(draftKey, (sent) => handlers.current.restore(sent));
    const stopRefs = registerComposerReferences(draftKey, (ref) => handlers.current.addRef(ref));
    return () => { stopRestore(); stopRefs(); };
  }, [draftKey]);
}

interface PersistInput {
  draftKey: string | null;
  identity: string;
  isDraft: boolean;
  text: string;
  refs: SessionRef[];
  uploads: AttachmentUploadController;
  setText: (text: string) => void;
  setRefs: (refs: SessionRef[]) => void;
  draftUploadId: { current: string | null };
  withBucket: (draft: ComposerDraft) => ComposerDraft;
}

/** One effect both LOADS on scope change and SAVES on content change, told apart by comparing the
 *  live identity to a ref — so switching scope swaps the draft cleanly and never writes the
 *  outgoing content under the incoming key. */
function usePersistedDraft(input: PersistInput): void {
  const loadedIdentity = useRef<string | undefined>(undefined);
  const { draftKey, identity, isDraft, text, refs, uploads } = input;
  useEffect(() => {
    if (loadedIdentity.current !== identity) {
      loadedIdentity.current = identity;
      // No stable scope (transient empty sessionId) → leave the content untouched.
      if (!draftKey) return;
      const stored = loadDraft(draftKey);
      if (isDraft && stored?.draftUploadId) input.draftUploadId.current = stored.draftUploadId;
      input.setText(stored?.text ?? '');
      input.setRefs(stored?.refs ?? []);
      uploads.replaceRestored(stored?.attachments ?? []);
      return;
    }
    saveDraft(draftKey, input.withBucket({
      text, attachments: completedAttachmentMetas(uploads.items), ...(refs.length ? { refs } : {}),
    }));
    // Content and scope drive this effect; the helpers are re-created every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, identity, text, refs, uploads.items, isDraft, uploads.replaceRestored]);
}
