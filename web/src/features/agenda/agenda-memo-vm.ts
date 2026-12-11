import type { AgendaItemInfo, AgendaItemInput } from './agenda-types';
import { MAX_TITLE } from './agenda-form-vm';

// The Memos tab: undated notes and to-dos, grouped by project (no project first, where quick-add
// lands without a filter), open ones newest on top, done ones kept apart in a collapsed group.

export interface MemoGroup {
  /** The project id, '' for memos without one. */
  key: string;
  projectId?: string;
  memos: AgendaItemInfo[];
}

export interface MemoSections {
  groups: MemoGroup[];
  /** Done memos, latest done first. */
  done: AgendaItemInfo[];
}

function doneAt(memo: AgendaItemInfo): number {
  return memo.completedAt ?? memo.updatedAt;
}

export function memoSections(memos: AgendaItemInfo[]): MemoSections {
  const open = memos.filter((memo) => memo.status !== 'done').sort((a, b) => b.createdAt - a.createdAt);
  const byProject = new Map<string, AgendaItemInfo[]>();
  for (const memo of open) byProject.set(memo.projectId ?? '', [...(byProject.get(memo.projectId ?? '') ?? []), memo]);
  const keys = [...byProject.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  return {
    groups: keys.map((key) => ({ key, ...(key ? { projectId: key } : {}), memos: byProject.get(key) ?? [] })),
    done: memos.filter((memo) => memo.status === 'done').sort((a, b) => doneAt(b) - doneAt(a)),
  };
}

/** The memo a quick-add line makes, filed under the project filter; null for a blank line. */
export function quickMemoInput(text: string, projectFilter: string): AgendaItemInput | null {
  const title = text.trim().slice(0, MAX_TITLE);
  if (!title) return null;
  return projectFilter ? { kind: 'memo', title, projectId: projectFilter } : { kind: 'memo', title };
}

/** The notes' first non-empty line, for the row's one-line excerpt. */
export function memoExcerpt(notes: string | undefined): string {
  return (notes ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
}
