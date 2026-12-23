// Verifies the keyboard-aware viewport core mirrors a visualViewport-like source into the
// `--cortex-vvh` / `--cortex-vvt` CSS variables and reacts to keyboard-driven resize/scroll events.
// Pure (node env, no DOM) — exercises `attachViewportHeight` with injected fakes.
import { describe, expect, it } from 'vitest';
import {
  attachViewportHeight, keyboardOpen, KEYBOARD_ATTR, SAFE_BOTTOM_VAR, VVH_VAR, VVT_VAR,
} from './use-viewport-height';

type Listener = () => void;

function fakeTarget() {
  const vars: Record<string, string> = {};
  return {
    vars,
    target: {
      setProperty: (n: string, v: string) => {
        vars[n] = v;
      },
      removeProperty: (n: string) => {
        delete vars[n];
      },
    },
  };
}

function fakeViewport(initial: { height: number; offsetTop: number }) {
  const listeners: Record<string, Listener[]> = { resize: [], scroll: [] };
  return {
    vv: {
      height: initial.height,
      offsetTop: initial.offsetTop,
      addEventListener: (t: string, fn: Listener) => listeners[t].push(fn),
      removeEventListener: (t: string, fn: Listener) => {
        listeners[t] = listeners[t].filter((l) => l !== fn);
      },
    },
    listeners,
    fire: (t: 'resize' | 'scroll') => listeners[t].forEach((l) => l()),
  };
}

describe('attachViewportHeight', () => {
  it('shrinks height and tracks offset when the keyboard opens/closes', () => {
    const { vars, target } = fakeTarget();
    const { vv, fire } = fakeViewport({ height: 800, offsetTop: 0 });
    attachViewportHeight(target, vv);
    // Keyboard opens: visual viewport shrinks and (if the browser pans) offsetTop grows.
    vv.height = 480;
    vv.offsetTop = 60;
    fire('resize');
    expect(vars[VVH_VAR]).toBe('480px');
    expect(vars[VVT_VAR]).toBe('60px');
    // Keyboard closes.
    vv.height = 800;
    vv.offsetTop = 0;
    fire('scroll');
    expect(vars[VVH_VAR]).toBe('800px');
    expect(vars[VVT_VAR]).toBe('0px');
  });

  it('detaches listeners and clears the vars on cleanup', () => {
    const { vars, target } = fakeTarget();
    const { vv, listeners } = fakeViewport({ height: 800, offsetTop: 0 });
    const cleanup = attachViewportHeight(target, vv);
    cleanup();
    expect(listeners.resize).toHaveLength(0);
    expect(listeners.scroll).toHaveLength(0);
    expect(vars[VVH_VAR]).toBeUndefined();
    expect(vars[VVT_VAR]).toBeUndefined();
  });
});

function fakeRoot() {
  const attrs: Record<string, string> = {};
  return {
    attrs,
    root: {
      setAttribute: (n: string, v: string) => { attrs[n] = v; },
      removeAttribute: (n: string) => { delete attrs[n]; },
    },
  };
}

describe('keyboard signal', () => {
  it('drops the bottom safe-area inset while the keyboard covers the screen, and restores it after', () => {
    const { vars, target } = fakeTarget();
    const { attrs, root } = fakeRoot();
    const { vv, fire } = fakeViewport({ height: 800, offsetTop: 0 });
    attachViewportHeight(target, vv, { layoutHeight: () => 800, root });
    // Keyboard closed: the variable is unset, so chrome falls back to the real inset.
    expect(vars[SAFE_BOTTOM_VAR]).toBeUndefined();
    expect(attrs[KEYBOARD_ATTR]).toBeUndefined();

    vv.height = 460;
    fire('resize');
    expect(vars[SAFE_BOTTOM_VAR]).toBe('0px');
    expect(attrs[KEYBOARD_ATTR]).toBe('open');

    vv.height = 800;
    fire('resize');
    expect(vars[SAFE_BOTTOM_VAR]).toBeUndefined();
    expect(attrs[KEYBOARD_ATTR]).toBeUndefined();
  });

  it('does not take a collapsing browser toolbar for a keyboard', () => {
    expect(keyboardOpen(800, 744)).toBe(false);
    expect(keyboardOpen(800, 480)).toBe(true);
  });

  it('clears the signal on cleanup, even with the keyboard still up', () => {
    const { vars, target } = fakeTarget();
    const { attrs, root } = fakeRoot();
    const { vv } = fakeViewport({ height: 400, offsetTop: 0 });
    const cleanup = attachViewportHeight(target, vv, { layoutHeight: () => 800, root });
    expect(vars[SAFE_BOTTOM_VAR]).toBe('0px');
    cleanup();
    expect(vars[SAFE_BOTTOM_VAR]).toBeUndefined();
    expect(attrs[KEYBOARD_ATTR]).toBeUndefined();
  });
});
