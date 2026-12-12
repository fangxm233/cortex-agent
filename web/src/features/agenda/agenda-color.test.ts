import { describe, expect, it } from 'vitest';
import { projectColor, projectSlot } from './agenda-color';

describe('project colours', () => {
  it('hashes a project to a stable slot and gives no project the accent', () => {
    expect(projectSlot('robot-arm')).toBe(projectSlot('robot-arm'));
    expect(projectSlot(undefined)).toBeNull();
    expect(projectColor(undefined).solid).toBe('var(--proto-accent)');
    expect(projectColor('robot-arm').solid).toContain('var(--viz-');
    expect(projectColor('robot-arm').tint).toContain('var(--proto-card)');
  });

  it('spreads ids over six distinct hues, none of them red or the accent-like blue and indigo on their own', () => {
    const slots = new Set(Array.from({ length: 60 }, (_, i) => projectSlot(`project-${i}`)));
    expect(slots.size).toBe(6);
    const colours = new Set(Array.from({ length: 60 }, (_, i) => projectColor(`project-${i}`).solid));
    expect(colours.size).toBe(6);
    expect([...colours].some((c) => /^var\(--viz-[1678]\)$/.test(c) || c.includes('--viz-8') || c.includes('--viz-6'))).toBe(false);
  });
});
