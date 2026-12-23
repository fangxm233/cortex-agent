// BLUR BUDGET: only stationary chrome, a sheet, or a small open overlay samples
// the backdrop. Scrolling cards and controls use shared material fills without
// filters. Keep `card` opaque for reading/media and sticky text occlusion.
export const MC = {
  backdrop: 'var(--app-backdrop)',
  /** Chrome pane fill. Only valid together with `glassFilter` — see the blur budget above. */
  glass: 'var(--glass-1)',
  /** Raised translucent fill with NO filter of its own; composites over whatever is behind it. */
  glassRaised: 'var(--glass-2)',
  glassFilter: 'var(--glass-filter)',
  /** Stable reading/occlusion fill, not the default material for list cards. */
  card: 'var(--m-card)',
  ink: 'var(--m-ink)',
  sub: 'var(--m-sub)',
  body: 'var(--m-body)',
  muted: 'var(--m-muted)',
  faint: 'var(--m-faint)',
  hairline: 'var(--m-hairline)',
  divider: 'var(--m-divider)',
  cardBorder: 'var(--m-card-border)',
  run: 'var(--m-run)',
  runBg: 'var(--m-run-bg)',
  runBorder: 'var(--m-run-border)',
  amber: 'var(--m-amber)',
  amberInk: 'var(--m-amber-ink)',
  amberText: 'var(--m-amber-text)',
  amberBg: 'var(--m-amber-bg)',
  amberBorder: 'var(--m-amber-border)',
  amberCard: 'var(--m-amber-card)',
  done: 'var(--m-done)',
  doneBg: 'var(--m-done-bg)',
  fail: 'var(--m-fail)',
  failBg: 'var(--m-fail-bg)',
  failBorder: 'var(--m-fail-border)',
  gray: 'var(--m-gray)',
  grayInk: 'var(--m-gray-ink)',
  inkSolid: 'var(--ink-solid-bg)',
  inkSolidFg: 'var(--ink-solid-fg)',
} as const;

/** The code face, for code only: commands, paths, ids, keys, hashes, log text. Names, models, times,
 *  counts, labels and chips take the UI face (set no font) with `M_NUM` where figures align. */
export const MONO = "'IBM Plex Mono', ui-monospace, Menlo, monospace";

/** Set to `0px` on the root while the soft keyboard is up (mobile/use-viewport-height): the keyboard
 *  covers the home indicator, so the bottom safe-area inset would only float chrome above it. */
export const M_SAFE_BOTTOM_VAR = '--cortex-safe-bottom';
/** The bottom safe-area inset as chrome should use it: the inset, or nothing while the keyboard is
 *  up. Use this instead of a bare `env(safe-area-inset-bottom)` for anything pinned to the bottom. */
export const M_SAFE_BOTTOM = `var(${M_SAFE_BOTTOM_VAR}, env(safe-area-inset-bottom))`;

/** Bottom edge of floating screen chrome (the new-session button), above the home indicator. */
export const M_FLOAT_BOTTOM = `max(26px, calc(10px + ${M_SAFE_BOTTOM}))`;
/** Horizontal page gutter shared by every floating layer on a tab screen (header, list, buttons). */
export const M_GUTTER = 12;
/** Tab-screen scroll padding: the list edges line up with the header. */
export const M_TAB_BODY_PADDING = `12px ${M_GUTTER}px 0`;
/** Figures inside list rows: body font with fixed-width digits (mono falls back per glyph next to CJK). */
export const M_NUM = { fontVariantNumeric: 'tabular-nums' } as const;
