import { describe, expect, it } from 'vitest';
import { projectColor, projectSlot } from './agenda-color';

describe('project colours', () => {
  it('hashes a project to a stable slot and gives no project the accent', () => {
    expect(projectSlot('robot-arm')).toBe(projectSlot('robot-arm'));
    expect(projectSlot(undefined)).toBeNull();
    expect(projectColor(undefined).solid).toBe('var(--proto-accent)');
    expect(projectColor('robot-arm').solid).toMatch(/^var\(--viz-[1-7]\)$/);
    expect(projectColor('robot-arm').tint).toContain('var(--proto-card)');
  });

  it('spreads ids over all six slots and never uses the red one', () => {
    const slots = new Set(Array.from({ length: 60 }, (_, i) => projectSlot(`project-${i}`)));
    expect(slots.size).toBe(6);
    const colours = new Set(Array.from({ length: 60 }, (_, i) => projectColor(`project-${i}`).solid));
    expect([...colours].some((c) => c.includes('--viz-8') || c.includes('--viz-6'))).toBe(false);
  });
});
