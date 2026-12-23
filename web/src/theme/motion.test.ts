// The app's Motion setting outranks the OS for script-driven motion, the way index.css lets
// `data-motion` outrank `prefers-reduced-motion` for CSS animation.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion } from './theme';

function stubEnv(mode: string | null, osReduce: boolean): void {
  vi.stubGlobal('document', { documentElement: { getAttribute: (name: string) => (name === 'data-motion' ? mode : null) } });
  vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: osReduce && query.includes('reduce') }) });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('prefersReducedMotion', () => {
  it('follows the OS while the setting is System', () => {
    stubEnv(null, true);
    expect(prefersReducedMotion()).toBe(true);
    stubEnv(null, false);
    expect(prefersReducedMotion()).toBe(false);
  });

  it('reduces motion when the app says Reduced, whatever the OS says', () => {
    stubEnv('reduced', false);
    expect(prefersReducedMotion()).toBe(true);
  });

  it('keeps motion when the app says Full, though the OS asks for less', () => {
    stubEnv('full', true);
    expect(prefersReducedMotion()).toBe(false);
  });

  it('is false with no DOM at all', () => {
    expect(prefersReducedMotion()).toBe(false);
  });
});
