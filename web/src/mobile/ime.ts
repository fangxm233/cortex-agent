// While an input method is composing (pinyin, kana, a phone keyboard's word suggestion), Enter
// confirms the candidate and Escape cancels the candidate list: neither is meant for the app. A
// field that sends, submits or closes on those keys must let them pass while composing.
//
// Two signals, because neither is enough alone: `isComposing` is the standard flag, and WebKit
// (iOS, macOS WKWebView) delivers the Enter that commits a candidate with `isComposing` already
// false but `keyCode` 229 ("the IME took this key").

interface KeyLike {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/** True when this key event belongs to an input method's composition, not to the app. Takes a
 *  React keyboard event or a DOM KeyboardEvent. */
export function isImeComposing(event: KeyLike): boolean {
  const native = event.nativeEvent ?? event;
  return native.isComposing === true || event.isComposing === true
    || native.keyCode === 229 || event.keyCode === 229;
}
