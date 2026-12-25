// Where the cursor goes when a conversation opens on the desktop: into the composer, so the next
// keystroke is the reply. Never on a phone or a touch screen — focusing a field there pops the
// on-screen keyboard over the transcript the reader just opened — and never away from another
// field the user is typing in (the rail's filter, a dialog's input).

interface FocusTarget {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

/** True when `active` is a place the user types or a dialog holds focus: leave the cursor there. */
export function holdsTyping(active: FocusTarget | null | undefined, own: unknown): boolean {
  if (!active || active === own) return false;
  const tag = (active.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return true;
  return !!active.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"]');
}

/** The primary pointer is a finger: an auto-focus would raise an on-screen keyboard. */
function coarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/** Put the cursor in the composer unless the layout is mobile, the screen is touch-first, or the
 *  user is typing somewhere else. */
export function focusComposerOnOpen(input: HTMLTextAreaElement | null, mobileLayout: boolean): boolean {
  if (!input || mobileLayout || coarsePointer() || typeof document === 'undefined') return false;
  if (holdsTyping(document.activeElement as FocusTarget | null, input)) return false;
  input.focus({ preventScroll: true });
  return true;
}
