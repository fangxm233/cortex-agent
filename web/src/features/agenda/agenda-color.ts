// Project colours: a project id hashes to one of six hues built on the theme's categorical palette
// (`--viz-*`, tuned for light and dark). Its red is overdue's colour, and its blue and indigo sit
// too close to the default accent, which means "no project"; a teal and a violet mixed from the
// neighbouring hues take their places. Bars are a tint of the colour over the card, with text
// mixed toward ink so it reads in either theme.

const SLOTS = [
  'var(--viz-3)',
  'var(--viz-5)',
  'color-mix(in oklch, var(--viz-5) 50%, var(--viz-7))',
  'var(--viz-2)',
  'color-mix(in oklch, var(--viz-3) 50%, var(--viz-1))',
  'var(--viz-4)',
] as const;

export interface ProjectColor {
  /** Dots, rings, list bars. */
  solid: string;
  /** An all-day or multi-day bar's fill. */
  tint: string;
  /** Text on the tint. */
  ink: string;
}

/** FNV-1a over the id's UTF-16 units: stable across sessions and machines. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The palette slot (0..5) of a project, or null for none. */
export function projectSlot(projectId: string | undefined): number | null {
  return projectId ? hash(projectId) % SLOTS.length : null;
}

export function projectColor(projectId: string | undefined): ProjectColor {
  const slot = projectSlot(projectId);
  const solid = slot === null ? 'var(--proto-accent)' : SLOTS[slot];
  return {
    solid,
    tint: `color-mix(in srgb, ${solid} 16%, var(--proto-card))`,
    ink: `color-mix(in srgb, ${solid} 62%, var(--proto-ink))`,
  };
}
