import { useCallback, useMemo } from 'react';
import { useVocab } from '@/i18n';
import type { AgendaItemInfo, AgendaOccurrenceInfo } from './agenda-types';
import { quickTaskInput, taskGroups, type TaskGroup, type TaskRow } from './agenda-task-vm';
import { doneToggleInput } from './agenda-vm';
import { useAgendaTaskList, type AgendaMutations } from './useAgendaResource';

// The Tasks tab's data and its quick actions. Done tasks always come along so the collapsed "Done"
// group can count them; Show done only opens it.

export interface AgendaTasks {
  groups: TaskGroup[];
  loaded: boolean;
  loadFailed: boolean;
  /** Adds the quick-add line as a task under the project filter, due on `date` when given; true once added. */
  add: (text: string, date?: string) => Promise<boolean>;
  toggle: (row: TaskRow) => void;
}

export interface AgendaTasksOptions {
  enabled: boolean;
  projectFilter: string;
  displayZone: string;
  now: number;
  mutations: AgendaMutations;
  onError: (title: string, error: unknown) => void;
}

/** A repeating task's row as the occurrence it stands for (its next due), so the editor and the
 *  done toggle act on that one occurrence. */
export function rowOccurrence(row: TaskRow): AgendaOccurrenceInfo | undefined {
  const { item, due } = row;
  if (!item.repeat || !due) return undefined;
  return {
    itemId: item.id, occurrence: due.occurrence, kind: 'task', title: item.title, allDay: due.allDay, timezone: due.timezone,
    start: due.wall, startAt: due.at, status: item.status, repeating: true, overdue: row.overdue, projectId: item.projectId, location: item.location,
  };
}

function doneSubject(row: TaskRow) {
  const occurrence = rowOccurrence(row);
  if (occurrence) return occurrence;
  return { itemId: row.item.id, occurrence: row.due?.occurrence ?? '', repeating: false, status: row.item.status };
}

export function useAgendaTasks({ enabled, projectFilter, displayZone, now, mutations, onError }: AgendaTasksOptions): AgendaTasks {
  const L = useVocab();
  const list = useAgendaTaskList(enabled ? { projectId: projectFilter || undefined, includeDone: true } : null);
  const add = useCallback(async (text: string, date?: string) => {
    const input = quickTaskInput(text, projectFilter, date ? { date, timeZone: displayZone } : undefined);
    if (!input) return false;
    try {
      await mutations.add(input);
      return true;
    } catch (error) {
      onError(L.agSaveFailed, error);
      return false;
    }
  }, [projectFilter, displayZone, mutations, onError, L]);
  const toggle = useCallback((row: TaskRow) => {
    mutations.update(doneToggleInput(doneSubject(row))).catch((error) => onError(L.agSaveFailed, error));
  }, [mutations, onError, L]);
  const items: AgendaItemInfo[] | undefined = list.data;
  return {
    groups: useMemo(() => (items ? taskGroups(items, now, displayZone) : []), [items, now, displayZone]),
    loaded: items !== undefined,
    loadFailed: list.isError && !items,
    add, toggle,
  };
}
