// Project colours: a project id hashes to one of six slots of the theme's categorical palette
// (`--viz-*`, tuned for light and dark), skipping its red (overdue's colour) and the slot that does
// not change between themes. No project takes the accent. Bars are a tint of the colour over the
// card, with text mixed toward ink so it reads in either theme.

const SLOTS = ['--viz-3', '--viz-5', '--viz-7', '--viz-2', '--viz-1', '--viz-4'] as const;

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
  const solid = slot === null ? 'var(--proto-accent)' : `var(${SLOTS[slot]})`;
  return {
    solid,
    tint: `color-mix(in srgb, ${solid} 16%, var(--proto-card))`,
    ink: `color-mix(in srgb, ${solid} 70%, var(--proto-ink))`,
  };
}
