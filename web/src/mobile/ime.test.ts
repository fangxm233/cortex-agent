import { describe, expect, it } from 'vitest';
import { isImeComposing } from './ime';

describe('isImeComposing', () => {
  it('flags a key while the input method is composing', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
  });

  it('flags the WebKit Enter that commits a candidate (keyCode 229, isComposing already false)', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });

  it('lets a plain Enter or Escape through', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing({ keyCode: 27, nativeEvent: { isComposing: false, keyCode: 27 } })).toBe(false);
  });
});
