import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { rewindStats, type ChatRow } from '@/features/session/transcript/transcript-vm';
import type { SessionRewind } from '@/features/session/chat/useChatSession';
import { copyText } from '@/lib/clipboard';
import type { MEditMode, MMsgMenu } from './MChatView';

type UserRow = Extract<ChatRow, { kind: 'user' }>;

function editableRow(row: ChatRow | null | undefined): row is UserRow & { turnIndex: number } {
  return !!row && row.kind === 'user' && row.turnIndex !== undefined;
}

export interface MobileMessageEdit {
  /** An edit owns the composer: send = rewind to that turn and regenerate. */
  armed: boolean;
  editing: MEditMode | null;
  msgMenu: MMsgMenu | null;
  /** Long-press on a row: open its action menu, floated where the held bubble was. */
  hold: (rowIndex: number, anchorTop: number | null) => void;
  /** Send the composer text as the edited turn's replacement. */
  submit: (text: string) => void;
}

/** The composer's text is persisted as it changes, so an edit's text lands in the saved draft. When
 *  the chat goes away mid-edit (back, or the app sent to the background) the text the user had before the edit
 *  is saved back, so the edited message does not come back as an ordinary draft and the real draft
 *  is not lost. */
function useDraftKeptThroughEdit(
  editing: boolean,
  preEditText: { current: string },
  keepDraft: ((text: string) => void) | undefined,
): void {
  const keep = useRef(keepDraft);
  keep.current = keepDraft;
  useEffect(() => {
    if (!editing) return undefined;
    const restore = (): void => keep.current?.(preEditText.current);
    const onHide = (): void => { if (document.visibilityState === 'hidden') restore(); };
    const doc = typeof document === 'undefined' ? null : document;
    doc?.addEventListener('visibilitychange', onHide);
    return () => {
      doc?.removeEventListener('visibilitychange', onHide);
      // On an unmount mid-edit this is what saves the user's draft. When the edit ends in place
      // the composer is set back to the same text, so saving it here as well changes nothing.
      restore();
    };
  }, [editing, preEditText]);
}

/**
 * Long-press menu + message edit: editing hijacks the composer with the row's text and gives the
 * typed text back on cancel (or once the rewind is sent).
 */
export function useMobileMessageEdit(input: {
  rows: ChatRow[];
  running: boolean;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  rewind: SessionRewind;
  onStart: () => void;
  /** Store `text` as the composer's saved draft. While an edit owns the composer, the saved draft
   *  is the message being edited; leaving the chat mid-edit puts the user's own draft back. */
  keepDraft?: (text: string) => void;
}): MobileMessageEdit {
  const { rows, running, setText, rewind } = input;
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [menuIdx, setMenuIdx] = useState<number | null>(null);
  const [menuAnchorTop, setMenuAnchorTop] = useState<number | null>(null);
  const preEditText = useRef('');
  useDraftKeptThroughEdit(editingIdx != null, preEditText, input.keepDraft);
  const finish = (): void => {
    setEditingIdx(null);
    setText(preEditText.current);
    preEditText.current = '';
  };
  const start = (rowIndex: number): void => {
    const row = rows[rowIndex];
    if (!editableRow(row) || running) return;
    // Switching to another message mid-edit keeps the draft from before the first edit.
    if (editingIdx == null) preEditText.current = input.text;
    input.onStart();
    setEditingIdx(rowIndex);
    setText(row.text);
  };
  // Disarm only when the edited row no longer exists. A running-state conflict must keep the draft.
  useEffect(() => {
    if (editingIdx == null) return;
    if (!editableRow(rows[editingIdx])) finish();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, editingIdx]);

  const editingRow = editingIdx != null ? rows[editingIdx] : null;
  const armed = editableRow(editingRow);
  const held = menuIdx != null ? rows[menuIdx] : null;
  const msgMenu: MMsgMenu | null = held && (held.kind === 'user' || held.kind === 'assistant')
    ? {
        rowIndex: menuIdx!,
        anchorTop: menuAnchorTop,
        onCopy: () => { void copyText(held.text); },
        ...(editableRow(held) ? { onEdit: () => start(menuIdx!), editDisabled: running || rewind.pending } : {}),
        onClose: () => setMenuIdx(null),
      }
    : null;
  return {
    armed,
    editing: armed ? { rowIndex: editingIdx!, ...rewindStats(rows, editingIdx!), onCancel: finish } : null,
    msgMenu,
    hold: (rowIndex, anchorTop) => { setMenuAnchorTop(anchorTop); setMenuIdx(rowIndex); },
    submit: (text) => {
      if (!editableRow(editingRow)) return;
      void rewind.submit(editingRow.turnIndex, text).then(finish, () => {});
    },
  };
}
