import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import {
  draftStorageKey, loadDraftAllowedPaths, loadDraftClean, saveDraftAllowedPaths, saveDraftClean,
} from '@/features/session/composer/composer-draft';
import {
  applyDraftSelection, EMPTY_DRAFT_SELECTION, seedDraftSelection, withDraftClean,
  type DraftSelection, type SelectionChange,
} from './selected-session';

/** The draft's engine, agent and clean choice. Clean and its authorized paths are kept per project
 *  draft like its text: they come back with the draft and are dropped while another session is open. */
export function useDraftSelection(isDraft: boolean, projectId: string): [DraftSelection, (change: SelectionChange) => void] {
  const trpc = useTRPC();
  const configQuery = useQuery(trpc.config.get.queryOptions({}));
  const draftKey = isDraft ? draftStorageKey({ isDraft: true, projectId }) : null;
  const [selection, setSelection] = useState<DraftSelection>(
    () => withDraftClean(EMPTY_DRAFT_SELECTION, loadDraftClean(draftKey), loadDraftAllowedPaths(draftKey)),
  );
  useEffect(() => {
    if (!isDraft || selection.selection || selection.agentName) return;
    const snapshot = configQuery.data?.models;
    if (!snapshot) return;
    const seeded = seedDraftSelection(configQuery.data?.selectionDefault, snapshot.default);
    if (seeded) setSelection((current) => withDraftClean(seeded, !!current.clean, current.allowedPaths));
  }, [isDraft, selection.selection, selection.agentName, configQuery.data]);
  useEffect(() => {
    setSelection((current) => withDraftClean(current, loadDraftClean(draftKey), loadDraftAllowedPaths(draftKey)));
  }, [draftKey]);
  const apply = useCallback((change: SelectionChange) => {
    if (change.clean !== undefined) saveDraftClean(draftKey, change.clean);
    if (change.allowedPaths !== undefined) saveDraftAllowedPaths(draftKey, change.allowedPaths);
    setSelection((current) => applyDraftSelection(current, change));
  }, [draftKey]);
  return [selection, apply];
}
