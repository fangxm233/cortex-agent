import { afterEach, describe, expect, it, vi } from 'vitest';
import { focusComposerOnOpen, holdsTyping } from './composer-focus';

const input = () => ({ focus: vi.fn() }) as unknown as HTMLTextAreaElement & { focus: ReturnType<typeof vi.fn> };
const el = (tagName: string, inDialog = false) => ({ tagName, closest: () => (inDialog ? {} : null) });

afterEach(() => { vi.unstubAllGlobals(); });

describe('composer focus on open', () => {
  it('never focuses on the mobile layout', () => {
    vi.stubGlobal('document', { activeElement: null });
    const box = input();
    expect(focusComposerOnOpen(box, true)).toBe(false);
    expect(box.focus).not.toHaveBeenCalled();
  });

  it('never focuses where the primary pointer is a finger', () => {
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('window', { matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' }) });
    const box = input();
    expect(focusComposerOnOpen(box, false)).toBe(false);
    expect(box.focus).not.toHaveBeenCalled();
  });

  it('focuses on the desktop unless the user is typing elsewhere', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('document', { activeElement: el('BUTTON') });
    const box = input();
    expect(focusComposerOnOpen(box, false)).toBe(true);
    expect(box.focus).toHaveBeenCalledWith({ preventScroll: true });
    vi.stubGlobal('document', { activeElement: el('INPUT') });
    const other = input();
    expect(focusComposerOnOpen(other, false)).toBe(false);
    expect(other.focus).not.toHaveBeenCalled();
  });

  it('treats fields and dialogs as holding the cursor, but not the composer itself', () => {
    const own = {};
    expect(holdsTyping(el('TEXTAREA'), own)).toBe(true);
    expect(holdsTyping({ tagName: 'DIV', isContentEditable: true }, own)).toBe(true);
    expect(holdsTyping(el('BUTTON', true), own)).toBe(true);
    expect(holdsTyping(el('BUTTON'), own)).toBe(false);
    expect(holdsTyping(own as never, own)).toBe(false);
    expect(holdsTyping(null, own)).toBe(false);
  });
});
