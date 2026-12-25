import { describe, expect, it } from 'vitest';
import { isImeKey } from './ime';

describe('isImeKey', () => {
  it('flags composing events, WebKit keyCode 229 and the Process key', () => {
    expect(isImeKey({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeKey({ key: 'Enter', isComposing: true })).toBe(true);
    expect(isImeKey({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeKey({ key: 'Enter', keyCode: 229 })).toBe(true);
    expect(isImeKey({ key: 'Process' })).toBe(true);
  });

  it('lets ordinary keys through', () => {
    expect(isImeKey({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isImeKey({ key: 'Escape' })).toBe(false);
    expect(isImeKey(null)).toBe(false);
  });
});
