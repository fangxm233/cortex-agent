import { useMemo, useRef, useState, type RefObject } from 'react';
import { formatBytes } from '@/lib/format';
import { useTheme } from '@/theme';
import type { DocItem } from './preview-item';
import { useViewHeight } from './useViewHeight';
import { useWorkspaceText } from './useWorkspaceText';
import { useVocabOptional } from '@/i18n';
import {
  VIEW_SANDBOX, VIEW_HEIGHT_DEFAULT, wrapViewDocument,
} from './html-sandbox';
import { viewWaitsForTap } from './view-weight';

// Renders `AttachmentMeta.type === 'view'` documents. The bytes are fetched HERE, by the parent,
// with the auth header — the frame itself can never reach the download endpoint (see html-sandbox.ts
// for why `src=` is not an option in either the browser or the desktop shell) — and are handed over
// as `srcdoc` inside a frame sandboxed to `allow-scripts` only.

/** Matches DocViewer's own text ceiling and the server's view file cap. */
const VIEW_SIZE_LIMIT = 2 * 1024 * 1024;

const mono = "'IBM Plex Mono',monospace";

export interface HtmlBodyProps {
  item: DocItem;
  /**
   * `inline` grows the frame to the document's reported height, bounded by the card ceiling.
   * `expanded` (modal / docked pane) fills its container and lets the document scroll itself.
   */
  mode?: 'inline' | 'expanded';
  /** A heavy view (see `view-weight.ts`) shows its size and waits for a tap before it runs. */
  holdHeavy?: boolean;
}

export function HtmlBody({ item, mode = 'expanded', holdHeavy = false }: HtmlBodyProps): JSX.Element {
  const L = useVocabOptional();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { html, srcDoc, state } = useViewDocument(item.path);
  const [released, setReleased] = useState(false);
  const inline = mode === 'inline';
  const reported = useViewHeight(frameRef, { enabled: inline });
  const placeholderHeight = inline ? VIEW_HEIGHT_DEFAULT : undefined;

  if (state !== 'ok' || html === null || srcDoc === null) {
    return (
      <Placeholder height={placeholderHeight}>
        {state === 'loading' && L.mediaViewLoading}
        {state === 'failed' && L.cmLoadFailed.replace('{name}', item.name)}
        {state === 'toolarge' && L.mediaViewTooLarge}
      </Placeholder>
    );
  }
  if (holdHeavy && !released && viewWaitsForTap(html)) {
    const size = formatBytes(new Blob([html]).size, { maxUnit: 'MB' });
    // Compact: nothing is coming until the tap, so the card does not hold the view's room.
    return <Placeholder onTap={() => setReleased(true)}>{L.mediaViewTapToLoad.replace('{size}', size)}</Placeholder>;
  }
  return <ViewFrame frameRef={frameRef} title={item.name} srcDoc={srcDoc} height={inline ? reported : '100%'} />;
}

function ViewFrame({ frameRef, title, srcDoc, height }: {
  frameRef: RefObject<HTMLIFrameElement>;
  title: string;
  srcDoc: string;
  height: number | string;
}): JSX.Element {
  return (
    <iframe
      ref={frameRef}
      title={title}
      // The whole isolation boundary. Read html-sandbox.ts before touching this attribute.
      sandbox={VIEW_SANDBOX}
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      loading="lazy"
      style={{ display: 'block', width: '100%', height, border: 0, background: 'var(--proto-card)' }}
    />
  );
}

/** The view's HTML, fetched with the auth header, and the document the frame is given. */
function useViewDocument(path: string): { html: string | null; srcDoc: string | null; state: ReturnType<typeof useWorkspaceText>['state'] } {
  const theme = useTheme();
  const { text: html, state } = useWorkspaceText(path, VIEW_SIZE_LIMIT);

  // Effective theme comes off the root attribute the theme layer already maintains; re-read it
  // whenever the preference changes so a view's form controls and scrollbars follow the app.
  // The frame is its own document, so the app's CSS variables do not reach it — the resolved
  // `--proto-ink` value is carried across explicitly rather than referenced.
  const { effectiveTheme, ink } = useMemo(() => {
    if (typeof document === 'undefined') return { effectiveTheme: 'light' as const, ink: undefined };
    const root = document.documentElement;
    return {
      effectiveTheme: root.getAttribute('data-theme') === 'dark' ? ('dark' as const) : ('light' as const),
      ink: getComputedStyle(root).getPropertyValue('--proto-ink').trim() || undefined,
    };
  }, [theme]);

  const srcDoc = useMemo(
    () => (html === null ? null : wrapViewDocument(html, { theme: effectiveTheme, ink })),
    [html, effectiveTheme, ink],
  );
  return { html, srcDoc, state };
}

function Placeholder({ children, height, onTap }: { children: React.ReactNode; height?: number; onTap?: () => void }): JSX.Element {
  return (
    <div
      role={onTap ? 'button' : undefined}
      onClick={onTap}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: height ?? '100%', minHeight: 88, padding: '20px',
        boxSizing: 'border-box', color: 'var(--proto-muted)', font: `500 11.5px ${mono}`,
        cursor: onTap ? 'pointer' : undefined,
      }}
    >
      {children}
    </div>
  );
}
