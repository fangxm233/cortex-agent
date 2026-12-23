import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

const spy = vi.hoisted(() => ({ parse: vi.fn(), katex: vi.fn() }));
vi.mock('@/lib/markdown', async (original) => {
  const real = await original<typeof import('@/lib/markdown')>();
  return { ...real, parseBlocks: (...args: Parameters<typeof real.parseBlocks>) => { spy.parse(...args); return real.parseBlocks(...args); } };
});
vi.mock('katex', async (original) => {
  const real = (await original<{ default: { renderToString: (t: string, o: object) => string } }>()).default;
  return { default: { renderToString: (text: string, options: object) => { spy.katex(text); return real.renderToString(text, options); } } };
});

import { ChatMarkdown } from './ChatMarkdown';

describe('ChatMarkdown caching', () => {
  it('parses and typesets a given text once, however often it is drawn', () => {
    const text = 'Energy: $E = mc^2$ and **bold**';
    const a = create(<ChatMarkdown text={text} renderMath />);
    const b = create(<ChatMarkdown text={text} renderMath />);
    act(() => a.update(<ChatMarkdown text={text} renderMath />));
    expect(spy.parse).toHaveBeenCalledTimes(1);
    expect(spy.katex).toHaveBeenCalledTimes(1);
    // The same text without math is a different parse.
    create(<ChatMarkdown text={text} />);
    expect(spy.parse).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.toJSON())).toContain('katex');
  });
});
