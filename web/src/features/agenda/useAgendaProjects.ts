import { useMemo } from 'react';
import { useVocab } from '@/i18n';
import { useCurrentProject } from '@/features/projects/CurrentProjectProvider';
import type { ChoiceOption } from './agenda-field-kit';

// The project choices the agenda offers: the filter (all projects first) and the editor's project
// field (no project first). The catch-all general project is not one an item can belong to.

export interface AgendaProjects {
  current?: string;
  filterOptions: ChoiceOption<string>[];
  editorOptions: ChoiceOption<string>[];
}

export function useAgendaProjects(): AgendaProjects {
  const L = useVocab();
  const { projects, currentProjectId } = useCurrentProject();
  return useMemo(() => {
    const own = projects.filter((p) => p.kind !== 'general').map((p) => ({ value: p.id, label: p.id }));
    const current = own.some((p) => p.value === currentProjectId) ? currentProjectId ?? undefined : undefined;
    return {
      current,
      filterOptions: [{ value: '', label: L.agAllProjects }, ...own],
      editorOptions: [{ value: '', label: L.agNoProject }, ...own],
    };
  }, [projects, currentProjectId, L]);
}
