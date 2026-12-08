import { loadDraft, mergeRestoredDraft, saveDraft, withDraftRef, type ComposerDraft } from './composer-draft';
import type { SessionRef } from './session-ref';

// What reaches a composer from outside it: a message coming back (an unsent message taken back to
// edit), or a conversation referenced from the rail. The composer showing that scope takes it in
// place; with none mounted it joins the stored draft and is there the next time the scope opens.

type RestoreHandler = (sent: ComposerDraft) => void;
type RefHandler = (ref: SessionRef) => void;

function handlerRegistry<T>() {
  const handlers = new Map<string, T>();
  return {
    get: (key: string) => handlers.get(key),
    register: (key: string, handler: T): (() => void) => {
      handlers.set(key, handler);
      return () => {
        if (handlers.get(key) === handler) handlers.delete(key);
      };
    },
  };
}

const restores = handlerRegistry<RestoreHandler>();
const references = handlerRegistry<RefHandler>();

/** The mounted composer for `key` takes restores from now on; the returned function stops that. */
export function registerComposerRestore(key: string, handler: RestoreHandler): () => void {
  return restores.register(key, handler);
}

/** The mounted composer for `key` takes added references from now on. */
export function registerComposerReferences(key: string, handler: RefHandler): () => void {
  return references.register(key, handler);
}

/** Add a referenced conversation to the `key` scope's composer. */
export function referenceInComposer(key: string | null, ref: SessionRef): void {
  if (!key) return;
  const handler = references.get(key);
  if (handler) {
    handler(ref);
    return;
  }
  saveDraft(key, withDraftRef(loadDraft(key), ref));
}

/** Put `sent` back in front of whatever the `key` scope's composer already holds. */
export function restoreIntoComposer(key: string | null, sent: ComposerDraft): void {
  if (!key) return;
  const handler = restores.get(key);
  if (handler) {
    handler(sent);
    return;
  }
  saveDraft(key, mergeRestoredDraft(loadDraft(key) ?? { text: '', attachments: [] }, sent));
}
