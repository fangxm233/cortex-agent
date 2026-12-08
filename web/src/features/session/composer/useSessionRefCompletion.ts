import { useEffect, useState, type RefObject } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc';
import { useProjectSessions } from '@/features/projects/useProjectSessions';
import {
  findSessionRefTrigger, MAX_SESSION_REFS, recentRefRows, removeSessionRefTrigger, searchRefRows,
  type SessionRef, type SessionRefSuggestion,
} from './session-ref';
import { moveIndex, useCaretRestore, type Edit, type PathKeyEvent } from './usePathCompletion';

export const REF_SEARCH_DEBOUNCE_MS = 200;
const SEARCH_LIMIT = 20;

export interface SessionRefCompletionHost {
  text: string;
  setText: (text: string) => void;
  /** The open conversation, which cannot reference itself; empty for a new-session draft. */
  sessionId: string;
  projectId: string | null;
  /** References already on the message. */
  refs: readonly SessionRef[];
  onPick: (ref: SessionRef) => void;
  /** Something else owns the composer for now (an edit, an answer). */
  disabled?: boolean;
  inputRef?: RefObject<HTMLTextAreaElement>;
}

export interface SessionRefCompletion {
  open: boolean;
  suggestions: SessionRefSuggestion[];
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  loading: boolean;
  /** The message already carries as many references as it may. */
  full: boolean;
  /** The field's text and caret after an edit or a caret move. */
  track: (text: string, caret: number) => void;
  dismiss: () => void;
  pick: (row: SessionRefSuggestion) => void;
  /** Keyboard handling for an open menu; true when the key was taken. */
  onKey: (event: PathKeyEvent) => boolean;
}

function useDebounced(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** The rows a `#query` offers: an empty query lists the project's recent conversations from the
 *  loaded session list; a word asks the server's title / id search. */
function useRefRows(query: string | null, host: SessionRefCompletionHost): { rows: SessionRefSuggestion[]; loading: boolean } {
  const trpc = useTRPC();
  const recent = useProjectSessions(host.projectId, 'direct').data;
  const settled = useDebounced(query ?? '', REF_SEARCH_DEBOUNCE_MS);
  const searching = !!query;
  const search = useQuery({
    ...trpc.sessions.search.queryOptions({ query: settled, limit: SEARCH_LIMIT }),
    enabled: searching && settled.length > 0, retry: false, placeholderData: keepPreviousData,
  });
  if (query === null) return { rows: [], loading: false };
  const exclude = new Set([host.sessionId, ...host.refs.map((ref) => ref.sessionId)]);
  if (!searching) return { rows: recentRefRows(recent ?? [], exclude, host.projectId), loading: !recent };
  const rows = searchRefRows(search.data ?? [], exclude, host.projectId);
  return { rows, loading: settled !== query || search.isFetching };
}

/**
 * The composer's `#` conversation picker: the trigger under the caret, the conversations it offers
 * and the keys that move through them — ↑↓ select, ⏎ / Tab reference, Esc closes and keeps the
 * text. A pick takes the `#query` out of the text and adds the conversation to the message's
 * references. Shared by the desktop and mobile composers.
 */
export function useSessionRefCompletion(host: SessionRefCompletionHost): SessionRefCompletion {
  const [seen, setSeen] = useState<Edit | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const caretRestore = useCaretRestore(host.inputRef, host.text);
  // Only the caret the field reported for THIS text counts (see usePathCompletion).
  const trigger = seen && seen.text === host.text ? findSessionRefTrigger(seen.text, seen.caret) : null;
  const open = !!trigger && trigger.start !== dismissedAt && !host.disabled;
  const full = host.refs.length >= MAX_SESSION_REFS;
  const { rows, loading } = useRefRows(open && trigger && !full ? trigger.query : null, host);
  const listKey = rows.map((row) => row.key).join('\n');
  useEffect(() => { setActiveIndex(0); }, [listKey]);

  const dismiss = (): void => setDismissedAt(trigger?.start ?? null);
  const track = (text: string, caret: number): void => {
    // Escape holds until the text changes away from that `#`; moving the caret alone keeps it.
    const edited = text !== seen?.text;
    setSeen({ text, caret });
    if (edited && findSessionRefTrigger(text, caret)?.start !== dismissedAt) setDismissedAt(null);
  };
  const pick = (row: SessionRefSuggestion): void => {
    if (!trigger || full) return;
    const edit = removeSessionRefTrigger(host.text, trigger);
    caretRestore.current = edit.caret;
    setSeen(edit);
    host.setText(edit.text);
    host.onPick(row.ref);
  };
  const onKey = refKeys({ open, rows, activeIndex, setActiveIndex, pick, dismiss });
  return {
    open, suggestions: open ? rows : [], activeIndex, setActiveIndex, loading: open && loading, full: open && full,
    track, dismiss, pick, onKey,
  };
}

interface RefKeyContext {
  open: boolean;
  rows: SessionRefSuggestion[];
  activeIndex: number;
  setActiveIndex: (update: (index: number) => number) => void;
  pick: (row: SessionRefSuggestion) => void;
  dismiss: () => void;
}

function refKeys(context: RefKeyContext): (event: PathKeyEvent) => boolean {
  return (event) => {
    if (!context.open || event.nativeEvent?.isComposing) return false;
    if (event.key === 'Escape') { context.dismiss(); return true; }
    const count = context.rows.length;
    if (count === 0 || event.shiftKey) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      context.setActiveIndex((index) => moveIndex(index, count, step));
      return true;
    }
    if (event.key !== 'Enter' && event.key !== 'Tab') return false;
    event.preventDefault();
    context.pick(context.rows[Math.min(context.activeIndex, count - 1)]);
    return true;
  };
}
