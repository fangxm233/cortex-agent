import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  applyPathEnter, applyPathPick, findPathTrigger, parsePathQuery, type PathSuggestion, type PickedPath,
} from './path-picker';
import { usePathPicker } from './usePathPicker';
import { isImeKey } from '@/lib/ime';

export interface PathCompletionHost {
  text: string;
  setText: (text: string) => void;
  /** A pick in a clean session also joins its allowed list. */
  onPicked?: (picked: PickedPath) => void;
  /** Something else owns the composer for now (an edit, an answer). */
  disabled?: boolean;
  /** The field whose caret follows a pick; without it the caret stays where the field puts it. */
  inputRef?: RefObject<HTMLTextAreaElement>;
}

export interface PathCompletion {
  open: boolean;
  suggestions: PathSuggestion[];
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  loading: boolean;
  error: string | null;
  /** The field's text and caret after an edit or a caret move. */
  track: (text: string, caret: number) => void;
  dismiss: () => void;
  pick: (row: PathSuggestion) => void;
  enter: (row: PathSuggestion) => void;
  /** Keyboard handling for an open menu; true when the key was taken. */
  onKey: (event: PathKeyEvent) => boolean;
  /** Replace the text and put the caret (a path inserted from the browser). */
  apply: (edit: Edit) => void;
}

export interface PathKeyEvent {
  key: string;
  shiftKey?: boolean;
  preventDefault: () => void;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export type Edit = { text: string; caret: number };

export function useCaretRestore(inputRef: RefObject<HTMLTextAreaElement> | undefined, text: string) {
  const pending = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = pending.current;
    if (caret === null || !inputRef?.current) return;
    pending.current = null;
    inputRef.current.focus();
    inputRef.current.setSelectionRange(caret, caret);
  }, [inputRef, text]);
  return pending;
}

export function moveIndex(index: number, count: number, step: number): number {
  return (Math.min(index, count - 1) + step + count) % count;
}

/**
 * The composer's `@` path completion: the trigger under the caret, the rows it offers, and the
 * keys that move through them — ↑↓ select, Tab / → enter a folder, ⏎ inserts, Esc closes and keeps
 * the text. Shared by the desktop and mobile composers.
 */
export function usePathCompletion(host: PathCompletionHost): PathCompletion {
  const [seen, setSeen] = useState<Edit | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const caretRestore = useCaretRestore(host.inputRef, host.text);
  // Only the caret the field reported for THIS text counts: a text replaced from elsewhere (another
  // session's draft, a send) has no caret yet, so it opens nothing.
  const trigger = seen && seen.text === host.text ? findPathTrigger(seen.text, seen.caret) : null;
  const open = !!trigger && trigger.start !== dismissedAt && !host.disabled;
  const picker = usePathPicker(open && trigger ? parsePathQuery(trigger.query) : null);
  const listKey = picker.suggestions.map((row) => row.key).join('\n');
  useEffect(() => { setActiveIndex(0); }, [listKey]);

  const commit = (edit: Edit): void => {
    caretRestore.current = edit.caret;
    setSeen(edit);
    host.setText(edit.text);
  };
  const track = (text: string, caret: number): void => {
    // Escape holds until the text changes away from that `@`; moving the caret alone keeps it.
    const edited = text !== seen?.text;
    setSeen({ text, caret });
    if (edited && findPathTrigger(text, caret)?.start !== dismissedAt) setDismissedAt(null);
  };
  const pick = (row: PathSuggestion): void => {
    if (!row.pick || !trigger) return;
    commit(applyPathPick(host.text, trigger, row.pick));
    picker.touch(row.pick);
    host.onPicked?.(row.pick);
  };
  const enter = (row: PathSuggestion): void => {
    if (row.enter && trigger) commit(applyPathEnter(host.text, trigger, row.enter));
  };
  const onKey = usePathKeys({ open, rows: picker.suggestions, activeIndex, setActiveIndex, pick, enter,
    dismiss: () => setDismissedAt(trigger?.start ?? null) });
  return {
    open, suggestions: open ? picker.suggestions : [], activeIndex, setActiveIndex,
    loading: open && picker.loading, error: open ? picker.error : null,
    track, dismiss: () => setDismissedAt(trigger?.start ?? null), pick, enter, onKey, apply: commit,
  };
}

interface PathKeyContext {
  open: boolean;
  rows: PathSuggestion[];
  activeIndex: number;
  setActiveIndex: (update: (index: number) => number) => void;
  pick: (row: PathSuggestion) => void;
  enter: (row: PathSuggestion) => void;
  dismiss: () => void;
}

type RowKey = (row: PathSuggestion, context: PathKeyContext) => boolean;

// What each key does to the highlighted row; false lets the key through to the field.
const ROW_KEYS: Record<string, RowKey> = {
  Tab: (row, context) => {
    if (row.enter) context.enter(row);
    else if (row.pick) context.pick(row);
    return true;
  },
  ArrowRight: (row, context) => {
    if (!row.enter) return false;
    context.enter(row);
    return true;
  },
  Enter: (row, context) => {
    if (row.pick) context.pick(row);
    else if (row.enter) context.enter(row);
    return true;
  },
};

function usePathKeys(context: PathKeyContext): (event: PathKeyEvent) => boolean {
  return (event) => {
    if (!context.open || isImeKey(event)) return false;
    if (event.key === 'Escape') { context.dismiss(); return true; }
    const count = context.rows.length;
    if (count === 0 || event.shiftKey) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      context.setActiveIndex((index) => moveIndex(index, count, step));
      return true;
    }
    const action = ROW_KEYS[event.key];
    const row = context.rows[Math.min(context.activeIndex, count - 1)];
    if (!action || !action(row, context)) return false;
    event.preventDefault();
    return true;
  };
}
