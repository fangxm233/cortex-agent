import { useCallback, useMemo } from 'react';
import { useVocab } from '@/i18n';
import type { AgendaItemInfo } from './agenda-types';
import { memoSections, quickMemoInput, type MemoSections } from './agenda-memo-vm';
import { doneToggleInput } from './agenda-vm';
import { useAgendaMemoList, type AgendaMutations } from './useAgendaResource';

// The Memos tab's data and its two quick actions. Done memos always come along, so the collapsed
// "Done (N)" group can count them; Show done only opens it.

export interface AgendaMemos {
  sections: MemoSections;
  loaded: boolean;
  loadFailed: boolean;
  /** Adds the quick-add line as a memo under the project filter; true once added. */
  add: (text: string) => Promise<boolean>;
  toggle: (memo: AgendaItemInfo) => void;
}

export interface AgendaMemosOptions {
  enabled: boolean;
  projectFilter: string;
  mutations: AgendaMutations;
  onError: (title: string, error: unknown) => void;
}

const NO_SECTIONS: MemoSections = { groups: [], done: [] };

export function useAgendaMemos({ enabled, projectFilter, mutations, onError }: AgendaMemosOptions): AgendaMemos {
  const L = useVocab();
  const list = useAgendaMemoList(enabled ? { projectId: projectFilter || undefined, includeDone: true } : null);
  const add = useCallback(async (text: string) => {
    const input = quickMemoInput(text, projectFilter);
    if (!input) return false;
    try {
      await mutations.add(input);
      return true;
    } catch (error) {
      onError(L.agSaveFailed, error);
      return false;
    }
  }, [projectFilter, mutations, onError, L]);
  const toggle = useCallback((memo: AgendaItemInfo) => {
    const subject = { itemId: memo.id, occurrence: '', repeating: false, status: memo.status };
    mutations.update(doneToggleInput(subject)).catch((error) => onError(L.agSaveFailed, error));
  }, [mutations, onError, L]);
  return {
    sections: useMemo(() => (list.data ? memoSections(list.data) : NO_SECTIONS), [list.data]),
    loaded: list.data !== undefined,
    loadFailed: list.isError && !list.data,
    add, toggle,
  };
}
