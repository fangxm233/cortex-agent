/**
 * IME (input method) guard for keyboard shortcuts.
 *
 * While a Chinese/Japanese/Korean input method is composing, the Enter that picks a candidate and
 * the Escape that cancels the candidate list both reach `keydown`. Treating them as "send" or
 * "stop" posts half-typed pinyin or interrupts a running turn. Most browsers flag those events with
 * `isComposing`; WebKit (Safari, the macOS WKWebView) commits the candidate with an Enter whose
 * `isComposing` is already false but whose `keyCode` is the legacy 229 ("Process"), so both are
 * checked.
 *
 * Accepts a React synthetic event (reads `nativeEvent`) or a DOM `KeyboardEvent`.
 */
export interface ImeKeyLike {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export const IME_PROCESS_KEY_CODE = 229;

export function isImeKey(event: ImeKeyLike | null | undefined): boolean {
  if (!event) return false;
  const native = event.nativeEvent;
  if (native?.isComposing || event.isComposing) return true;
  if (native?.keyCode === IME_PROCESS_KEY_CODE || event.keyCode === IME_PROCESS_KEY_CODE) return true;
  return event.key === 'Process';
}
