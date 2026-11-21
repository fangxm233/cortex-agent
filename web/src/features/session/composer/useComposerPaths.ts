import type { RefObject } from 'react';
import type { AllowedPath } from '@cortex-agent/ui-contract';
import type { DraftSelection, SelectionChange } from '@/features/session/state/selected-session';
import { insertPathAt, type PickedPath } from './path-picker';
import { useAllowedPaths, type AllowedPathsControl } from './useAllowedPaths';
import { usePathCompletion, type PathCompletion } from './usePathCompletion';

export interface ComposerPathsInput {
  sessionId: string;
  isDraft: boolean;
  text: string;
  setText: (text: string) => void;
  inputRef?: RefObject<HTMLTextAreaElement>;
  draft: DraftSelection;
  setDraft: (change: SelectionChange) => void;
  /** The open session runs clean (its row, or the draft it was just created from). */
  cleanSession: boolean;
  sessionPaths: AllowedPath[];
  /** Something else owns the composer for now (an edit, an answer). */
  disabled?: boolean;
}

export interface ComposerPaths {
  /** The clean conversation's allowed folders; null when it is not clean. */
  allowed: AllowedPathsControl | null;
  completion: PathCompletion;
  /** Put a path picked in the browser at the caret; in a clean conversation it is also allowed. */
  insert: (picked: PickedPath) => void;
}

/** The composer's server paths: `@` completion, browser inserts, and — in a clean conversation —
 *  adding every picked path to its allowed folders with write access. */
export function useComposerPaths(input: ComposerPathsInput): ComposerPaths {
  const allowed = useAllowedPaths({
    mode: input.isDraft ? (input.draft.clean ? 'draft' : null) : input.cleanSession ? 'session' : null,
    sessionId: input.sessionId,
    draftPaths: input.draft.allowedPaths,
    setDraftPaths: (paths) => input.setDraft({ allowedPaths: paths }),
    sessionPaths: input.sessionPaths,
  });
  const completion = usePathCompletion({
    text: input.text, setText: input.setText, inputRef: input.inputRef, disabled: input.disabled,
    onPicked: (picked) => allowed?.add(picked),
  });
  const insert = (picked: PickedPath): void => {
    const caret = input.inputRef?.current?.selectionStart ?? input.text.length;
    completion.apply(insertPathAt(input.text, caret, picked));
    allowed?.add(picked);
  };
  return { allowed, completion, insert };
}
