import { Fragment, memo, useRef, type CSSProperties, type ReactNode } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { useVocabOptional } from '@/i18n';
import { parseBlocks, type Block, type InlineNode } from '@/lib/markdown';
import { memoByString } from '@/lib/string-memo';
import { TABLE_AUTO_WIDTH, useFitTableColumns } from './table-fit';
import { useClipboardFeedback } from './useClipboardFeedback';
import { ChatMarkdownMedia } from './ChatMediaContext';
import { ChatSessionLink } from './ChatSessionLink';

const mono = "'IBM Plex Mono',monospace";
type InlineRenderer = (node: InlineNode, key: number) => ReactNode;
/** Each renderer receives its OWN narrowed variant, so adding an inline node type is a compile
 *  error here until it is handled rather than a silent `node.text` crash at runtime. */
type InlineRenderers = {
  [K in InlineNode['type']]: (node: Extract<InlineNode, { type: K }>, key: number) => ReactNode;
};

// A streamed reply re-renders several times a second, and every committed message re-renders with
// each live update of its transcript. Parsing and typesetting are pure functions of the text, so
// both are remembered by string: an unchanged message costs a lookup, not a parse or a KaTeX run.
// Caches are bounded (dropped whole when full) so the partial texts of a long stream do not pile up.
const katexMarkup = (display: boolean) => memoByString((text: string) => katex.renderToString(text, {
  displayMode: display,
  throwOnError: false,
  trust: false,
  maxExpand: 1000,
  maxSize: 50,
}), 1000);
const KATEX_INLINE = katexMarkup(false);
const KATEX_DISPLAY = katexMarkup(true);
const PARSE_PLAIN = memoByString((text: string) => parseBlocks(text, { math: false }), 500);
const PARSE_MATH = memoByString((text: string) => parseBlocks(text, { math: true }), 500);

function MathMarkup({ text, display }: { text: string; display: boolean }): JSX.Element {
  const markup = (display ? KATEX_DISPLAY : KATEX_INLINE)(text);
  const style: CSSProperties = display
    ? { overflowX: 'auto', overflowY: 'hidden', maxWidth: '100%' }
    : { display: 'inline-block', maxWidth: '100%', overflowX: 'auto', overflowY: 'hidden', verticalAlign: 'bottom' };
  const Tag = display ? 'div' : 'span';
  return <Tag style={style} dangerouslySetInnerHTML={{ __html: markup }} />;
}

const INLINE_RENDERERS: InlineRenderers = {
  text: (node, key) => <Fragment key={key}>{node.text}</Fragment>,
  bold: (node, key) => <strong key={key} style={{ fontWeight: 600, color: 'var(--proto-ink)' }}><Inline nodes={node.children} /></strong>,
  italic: (node, key) => <em key={key}><Inline nodes={node.children} /></em>,
  code: (node, key) => (
    // A light tint, not a chip: prose that names a lot of paths and flags should not read as spotted.
    <code key={key} style={{ font: `500 0.88em ${mono}`, background: 'var(--proto-rail)', borderRadius: 4, padding: '1px 4px' }}>
      {node.text}
    </code>
  ),
  math: (node, key) => <MathMarkup key={key} text={node.text} display={false} />,
  link: (node, key) => (
    <a key={key} href={node.href} target="_blank" rel="noreferrer" style={{ color: 'var(--proto-accent)', textDecoration: 'underline' }}>{node.text}</a>
  ),
  sessionLink: (node, key) => <ChatSessionLink key={key} sessionId={node.sessionId} title={node.text} />,
  image: (node, key) => <ChatMarkdownMedia key={key} alt={node.alt} src={node.src} />,
};

function Inline({ nodes }: { nodes: InlineNode[] }): JSX.Element {
  return <>{nodes.map((node, key) => (INLINE_RENDERERS[node.type] as InlineRenderer)(node, key))}</>;
}

type BlockOf<T extends Block['type']> = Extract<Block, { type: T }>;
/** Render options a block may consult. Renderers that ignore them simply omit the parameter. */
type RenderCtx = { wideTables: boolean; first: boolean };
type BlockRenderer = (block: Block, ctx: RenderCtx) => JSX.Element | null;

/** Headings step up from the body by a clear margin and take room above them, so a long reply reads
 *  as sections rather than one wall; the first block of a message needs no room above. */
function HeadingBlock({ block, first }: { block: BlockOf<'heading'>; first: boolean }): JSX.Element {
  const size = block.level <= 1 ? '1.25em' : block.level === 2 ? '1.14em' : '1.05em';
  return (
    <div style={{ fontSize: size, fontWeight: 600, lineHeight: 1.45, color: 'var(--proto-ink)', margin: first ? '0 0 -2px' : '10px 0 -2px' }}>
      <Inline nodes={block.inline} />
    </div>
  );
}

function ListBlock({ block }: { block: BlockOf<'list'> }): JSX.Element {
  const Tag = block.ordered ? 'ol' : 'ul';
  return (
    // The base stylesheet strips list markers; a reply's lists read as lists only with them back.
    <Tag start={block.start} style={{ margin: '0', paddingLeft: 22, listStyleType: block.ordered ? 'decimal' : 'disc', display: 'flex', flexDirection: 'column', gap: 4 }}>
      {block.items.map((item, index) => <li key={index}><ListItemBody blocks={item} /></li>)}
    </Tag>
  );
}

/** A one-paragraph item renders as bare text, as a tight list reads; an item with continuation
 *  paragraphs, code or a sublist stacks its blocks inside the item. */
function ListItemBody({ blocks }: { blocks: Block[] }): JSX.Element {
  if (blocks.length === 1 && blocks[0].type === 'paragraph') return <Inline nodes={blocks[0].inline} />;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {blocks.map((b, i) => <BlockView key={i} block={b} ctx={{ wideTables: false, first: i === 0 }} />)}
    </div>
  );
}

function CopyGlyph({ done }: { done: boolean }): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" strokeWidth="1.4" stroke={done ? 'var(--proto-success)' : 'currentColor'}>
      {done
        ? <path d="M3 7.4l2.6 2.6L11 4.6" strokeLinecap="round" strokeLinejoin="round" />
        : <><rect x="4.5" y="4.5" width="8" height="8" rx="1.5" /><path d="M2.5 9.5V3.5a1 1 0 0 1 1-1h6" /></>}
    </svg>
  );
}

// Hidden until the block is hovered or the button takes keyboard focus; a touch screen has no
// hover, so there it simply stays visible.
const CODE_COPY_REVEAL = [
  'pointer-events-none opacity-0 transition-opacity',
  'group-hover/code:pointer-events-auto group-hover/code:opacity-100',
  'focus-visible:pointer-events-auto focus-visible:opacity-100',
  '[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100',
].join(' ');

function CodeBlock({ block }: { block: BlockOf<'code'> }): JSX.Element {
  const L = useVocabOptional();
  const { copiedKey, copy } = useClipboardFeedback<true>(1500);
  const copied = copiedKey === true;
  const label = copied ? L.wbCopied : L.wbCopy;
  return (
    // A named group: a message row is itself a `group`, and hovering the message must not reveal
    // the button of every code block inside it.
    <div className="group/code" style={{ position: 'relative', margin: '2px 0' }}>
      <pre style={{
        font: `500 12.5px ${mono}`,
        // Stays a filled block, not glass: code is read character by character and a translucent
        // ground under a monospace grid is exactly where legibility goes first.
        background: 'var(--proto-alt)',
        border: '1px solid var(--proto-line)',
        borderRadius: 'var(--r-card)',
        padding: '10px 12px',
        overflow: 'auto',
        margin: 0,
      }}>
        <code>{block.text}</code>
      </pre>
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={() => { void copy(block.text, true); }}
        className={`${CODE_COPY_REVEAL} select-none text-proto-muted hover:text-proto-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--proto-accent)]`}
        style={{
          position: 'absolute', top: 6, right: 6, width: 24, height: 24, padding: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
          background: 'var(--proto-alt)', border: '1px solid var(--proto-line)', borderRadius: 'var(--r-chip)',
        }}
      >
        <CopyGlyph done={copied} />
      </button>
    </div>
  );
}

/** Cells wrap only once the table has hit its cap (see `TableBlock`) — until then the table is laid
 *  out at its max-content width, so a table that fits reads exactly as it did when cells were
 *  `nowrap`. `anywhere` rather than `break-word` so an unbreakable token (a long path, a hash)
 *  breaks inside the width its column is given instead of overflowing the cell. */
const CELL: CSSProperties = { border: '1px solid var(--proto-line)', padding: '4px 8px', overflowWrap: 'anywhere' };

function TableHead({ header }: { header: InlineNode[][] }): JSX.Element {
  return (
    <thead>
      <tr>
        {header.map((cell, index) => (
          <th key={index} style={{ ...CELL, textAlign: 'left', fontWeight: 650 }}>
            <Inline nodes={cell} />
          </th>
        ))}
      </tr>
    </thead>
  );
}

function TableBody({ rows }: { rows: InlineNode[][][] }): JSX.Element {
  return (
    <tbody>
      {rows.map((row, rowIndex) => (
        <tr key={rowIndex}>
          {row.map((cell, cellIndex) => (
            <td key={cellIndex} style={CELL}>
              <Inline nodes={cell} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

/** Narrowest column a wrapped table stays readable at. Wrapping to fit is an improvement only while
 *  the columns keep their shape; squeeze a six-column table into a phone and every cell becomes a
 *  one-word-per-line shred, which reads worse than swiping sideways. So the cap below never falls
 *  under `columns × MIN_COL_W`: past that count the table stops shrinking and scrolls instead. */
const MIN_COL_W = 96;

/** Widest a table may grow before its cells start wrapping, in two parts.
 *
 *  Reading width — a bled-out transcript table (`wide`) may reach `--chat-table-max-w`, twice the
 *  prose column, published by the host, but no further than the pane it bled out to: on a pane
 *  narrower than that it wraps to the pane rather than hiding its right side behind a scroll. A
 *  table that lives in a box it cannot break out of (mobile bubble, decision card, plan reader)
 *  gets `100%` of that box: it has nowhere to expand into, and a sideways scroll inside a
 *  vertically-scrolled feed is worse than a wrapped row.
 *  Column floor — `MIN_COL_W` per column, so column count, not just box width, decides.
 *
 *  Whichever is larger wins; the table takes `min(its own max-content, that)`. Under it nothing
 *  changes (no wrapping, no scrollbar); over it the cells wrap; over it AND wider than the visible
 *  box — a many-column table on a narrow pane or a phone — the block scrolls. */
function tableMaxWidth(columns: number, wide: boolean): string {
  // `100%` is the bled-out block, i.e. the pane; a host that publishes no variables leaves both
  // at the prose column.
  return `max(${wide ? 'min(var(--chat-table-max-w, 100%), 100%)' : '100%'}, ${columns * MIN_COL_W}px)`;
}

function columnCount(block: BlockOf<'table'>): number {
  return block.rows.reduce((max, row) => Math.max(max, row.length), block.header.length);
}

/** Prose is capped to a readable column, but a table is data: folding it into that column costs
 *  far more than the extra width does. When the host opts in AND publishes `--chat-bleed-w` (the
 *  desktop transcript measures its own pane), the block breaks symmetrically out of the column and
 *  centres the table on the whole pane; anything wider than the cap still scrolls inside the block.
 *  Without the variable the calc collapses to zero, so every other host keeps the old box.
 *  `max-content` (not the default shrink-to-fit) is what lets a table outgrow the block and scroll
 *  rather than silently wrap to the pane; `maxWidth` is then the only thing that makes it wrap.
 *  Which columns wrap is `useFitTableColumns`' call: short columns keep their one-line width and
 *  the long ones share the rest, rather than every column shrinking by the same fraction. */
function TableBlock({ block, wide }: { block: BlockOf<'table'>; wide: boolean }): JSX.Element {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  useFitTableColumns(wrapperRef, tableRef, JSON.stringify(block));
  const columns = columnCount(block);
  const width = wide ? 'var(--chat-bleed-w, 100%)' : '100%';
  return (
    <div ref={wrapperRef} style={{ width, marginLeft: wide ? `calc((100% - ${width}) / 2)` : undefined, overflowX: 'auto' }}>
      <table ref={tableRef} style={{ borderCollapse: 'collapse', fontSize: 13, margin: '0 auto', width: TABLE_AUTO_WIDTH, maxWidth: tableMaxWidth(columns, wide) }}>
        <colgroup>{Array.from({ length: columns }, (_, index) => <col key={index} />)}</colgroup>
        <TableHead header={block.header} />
        <TableBody rows={block.rows} />
      </table>
    </div>
  );
}

const BLOCK_RENDERERS: Record<Block['type'], BlockRenderer> = {
  heading: (block, ctx) => <HeadingBlock block={block as BlockOf<'heading'>} first={ctx.first} />,
  paragraph: (block) => <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}><Inline nodes={(block as BlockOf<'paragraph'>).inline} /></div>,
  list: (block) => <ListBlock block={block as BlockOf<'list'>} />,
  code: (block) => <CodeBlock block={block as BlockOf<'code'>} />,
  math: (block) => <MathMarkup text={(block as BlockOf<'math'>).text} display />,
  blockquote: (block) => <div style={{ borderLeft: '3px solid var(--proto-line)', paddingLeft: 12, color: 'var(--proto-muted)' }}><Inline nodes={(block as BlockOf<'blockquote'>).inline} /></div>,
  table: (block, ctx) => <TableBlock block={block as BlockOf<'table'>} wide={ctx.wideTables} />,
  hr: () => <div style={{ height: 1, background: 'var(--proto-line-2)', margin: '4px 0' }} />,
};

function BlockView({ block, ctx }: { block: Block; ctx: RenderCtx }): JSX.Element | null {
  return BLOCK_RENDERERS[block.type](block, ctx);
}

export const ChatMarkdown = memo(function ChatMarkdown({ text, dropTrailingHr = false, renderMath = false, wideTables = false }: {
  text: string;
  dropTrailingHr?: boolean;
  renderMath?: boolean;
  /** Opt-in (desktop transcript): let tables span the chat pane instead of the prose column. Off by
   *  default so hosts that own a narrow box of their own — decision cards, the plan reader, the
   *  mobile stream — are unaffected. */
  wideTables?: boolean;
}): JSX.Element {
  // Shared, cached result: read only (the trailing-hr trim below slices, never mutates).
  let blocks = (renderMath ? PARSE_MATH : PARSE_PLAIN)(text);
  // Opt-in (mobile chat): assistant messages often close with a `---` separator, which renders as a
  // dangling horizontal rule at the bottom of the bubble. Trim any trailing hr block(s). Default off,
  // so the desktop renderer is unchanged.
  if (dropTrailingHr) {
    let end = blocks.length;
    while (end > 0 && blocks[end - 1].type === 'hr') end--;
    if (end !== blocks.length) blocks = blocks.slice(0, end);
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {blocks.map((b, i) => (
        <BlockView key={i} block={b} ctx={{ wideTables, first: i === 0 }} />
      ))}
    </div>
  );
});
