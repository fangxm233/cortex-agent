import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ChatMarkdown } from './ChatMarkdown';
import { ChatSessionLinkContext, type ChatSessionLinkProps } from './ChatSessionLink';

describe('ChatMarkdown math', () => {
  it('renders all supported inline and display delimiters with KaTeX', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        text={'Inline $x^2$ and \\(y^2\\).\n\n$$\\int_0^1 x\\,dx$$\n\n\\[z = mx + b\\]'}
        renderMath
      />,
    );

    expect(html.match(/class="katex"/g)).toHaveLength(4);
    expect(html.match(/class="katex-display"/g)).toHaveLength(2);
  });

  it('keeps formulas literal unless math rendering is explicitly enabled', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'Inline $x^2$'} />);

    expect(html).not.toContain('class="katex"');
    expect(html).toContain('$x^2$');
  });

  it('leaves formulas in code spans and fenced blocks untouched', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown text={'Use `$x$` here.\n\n```tex\n$$y$$\n```'} renderMath />,
    );

    expect(html).not.toContain('class="katex"');
    expect(html).toContain('$x$</code>');
    expect(html).toContain('$$y$$');
  });

  it('does not crash on invalid or untrusted LaTeX', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown text={'$\\notARealCommand$ and $\\href{javascript:alert(1)}{click}$ and $\\rule{1000000em}{1em}$'} renderMath />,
    );

    expect(html).toContain('class="katex"');
    expect(html).toContain('\\notARealCommand');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('width="1000000em"');
    expect(html).not.toContain('border-right-width:1000000em');
    expect(html).toContain('width="50em"');
  });
});

describe('ChatMarkdown code blocks', () => {
  it('copies the raw block text from its copy button', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<ChatMarkdown text={'Run:\n\n```sh\necho "$HOME"\nls -la\n```'} />);
    });

    const button = renderer.root.findByProps({ 'aria-label': 'Copy' });
    act(() => button.props.onClick());

    expect(writeText).toHaveBeenCalledWith('echo "$HOME"\nls -la');
    vi.unstubAllGlobals();
  });
});

describe('ChatMarkdown links', () => {
  it('renders only safe hrefs as anchors', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown text={'[ok](https://example.org) [bad](javascript:alert(1)) [rel](./a.md) [data](data:text/html,x)'} />,
    );

    expect(html).toContain('href="https://example.org"');
    expect(html).toContain('href="./a.md"');
    expect(html).not.toMatch(/href="(javascript|data):/i);
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html).toContain('bad');
    expect(html).toContain('data');
  });
});

describe('ChatMarkdown session links', () => {
  const text = 'See [Quota gate](cortex://session/0f3c2a1e-1111-4222-8333-944455556666) and [x](cortex://other).';

  it('renders a session link through the host, and only that exact form', () => {
    const Chip = ({ sessionId, title }: ChatSessionLinkProps) => <b data-chip={sessionId}>{title}</b>;
    const html = renderToStaticMarkup(
      <ChatSessionLinkContext.Provider value={Chip}><ChatMarkdown text={text} /></ChatSessionLinkContext.Provider>,
    );
    expect(html).toContain('<b data-chip="0f3c2a1e-1111-4222-8333-944455556666">Quota gate</b>');
    expect(html).not.toContain('href');
    expect(html).toContain(' and x.');
  });

  it('renders a session link wrapped in bold or italics', () => {
    const Chip = ({ sessionId, title }: ChatSessionLinkProps) => <b data-chip={sessionId}>{title}</b>;
    const html = renderToStaticMarkup(
      <ChatSessionLinkContext.Provider value={Chip}>
        <ChatMarkdown text={'1. **[Quota gate](cortex://session/0f3c2a1e)**（09-27）\n2. *[Rate limit](cortex://session/aa11bb22)*'} />
      </ChatSessionLinkContext.Provider>,
    );
    expect(html).toMatch(/<strong[^>]*><b data-chip="0f3c2a1e">Quota gate<\/b><\/strong>（09-27）/);
    expect(html).toContain('<em><b data-chip="aa11bb22">Rate limit</b></em>');
    expect(html).not.toContain('cortex://');
  });

  it('reads as the plain title without a host', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={text} />);
    expect(html).toContain('See Quota gate and x.');
    expect(html).not.toContain('cortex://');
  });
});
