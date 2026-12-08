import { useNavigate } from 'react-router-dom';
import { useVocab } from '@/i18n';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import { draftStorageKey } from '@/features/session/composer/composer-draft';
import { referenceInComposer } from '@/features/session/composer/composer-restore';
import { useSelectedSession } from '@/features/session/state/SelectedSessionProvider';
import type { MenuItem } from '@/features/session/metadata/SessionMetadataMenuItems';
import type { RailSessionRow } from './rail-tree';

/** The rail menu's "reference in current conversation": the row's conversation joins the
 *  references of the open conversation's (or draft's) composer. Absent on the open conversation's
 *  own row, which cannot reference itself. */
export function useRailSessionRef(row: RailSessionRow): MenuItem[] {
  const L = useVocab();
  const navigate = useNavigate();
  const { currentProjectId } = useCurrentProject();
  const { selectedSessionId, isDraft } = useSelectedSession();
  if (row.selected || !selectedSessionId || selectedSessionId === row.sessionId) return [];
  const key = draftStorageKey({ isDraft, sessionId: selectedSessionId, projectId: currentProjectId ?? 'general' });
  return [{
    label: L.srReferenceHere,
    action: () => {
      referenceInComposer(key, { sessionId: row.sessionId, title: row.title });
      navigate('/workbench');
    },
  }];
}
