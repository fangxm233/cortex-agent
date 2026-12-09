import type { PageViewport, TextLayer } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { isMobileShell } from '@/lib/desktop-config';
import type { PageGeometry } from './pdf-render-protocol';
import './pdf-text-layer.css';

// Selectable text over a drawn PDF page. pdf.js lays the page's text out as transparent spans on
// top of the glyphs, so a drag selects — and copy takes — the real text while the canvas below
// shows the page. The layer follows its page slot's width, so it stays aligned as the viewer
// resizes, and the viewer's zoom transform scales it with the canvas.
// The mobile shell goes without: there the viewer's pinch and double-tap zoom own the touches.
//
// Selecting across the gaps between spans follows pdf.js's own viewer (web/text_layer_builder.js):
// while a selection is being made, an "end of content" block covers the page under the spans so
// blank space extends the selection instead of resetting it; engines whose native selection still
// jumps get that block moved next to the selection's moving end on every change.

/** Whether PDF pages carry a selectable text layer in this shell. */
export function pdfTextSelectable(): boolean {
  return !isMobileShell();
}

export type TextLayerClass = typeof TextLayer;

/** The page as its text layer sees it: unscaled, as pdf.js's PageViewport at scale 1 has it. */
export interface TextViewport extends PageGeometry {
  scale: number;
}

/** What a page's text layer is laid out from. */
export interface PageText {
  source: ReadableStream<TextContent> | TextContent;
  viewport: TextViewport;
}

export interface PageTextLayer {
  /** Settles once the page's text is laid out; rejects if it was removed first. */
  promise: Promise<void>;
  /** Stops laying out and takes the layer off the page. Safe to call more than once. */
  remove(): void;
}

/** Lay a page's `text` out over its `slot` (which must be positioned). */
export function mountTextLayer(TextLayerImpl: TextLayerClass, slot: HTMLElement, text: PageText): PageTextLayer {
  const { source, viewport } = text;
  const div = document.createElement('div');
  div.className = 'textLayer';
  // TextLayer reads only the scale, rotation and raw dimensions off its viewport.
  const layer = new TextLayerImpl({ textContentSource: source, container: div, viewport: viewport as unknown as PageViewport });
  const resize = new ResizeObserver(() => fitToSlot(div, slot, viewport));
  resize.observe(slot);
  fitToSlot(div, slot, viewport);
  div.addEventListener('mousedown', () => div.classList.add('selecting'));
  div.addEventListener('copy', copyPlainText);
  slot.append(div);
  const promise = layer.render().then(() => {
    const end = document.createElement('div');
    end.className = 'endOfContent';
    div.append(end);
    trackSelection(div, end);
  });
  return {
    promise,
    remove() {
      layer.cancel();
      resize.disconnect();
      untrackSelection(div);
      div.remove();
    },
  };
}

/** Size the layer to the page as the slot shows it. pdf.js positions the spans in percent of the
 *  layer and sizes their font by `--total-scale-factor` (CSS px per PDF unit); a rotated page's
 *  layer keeps the unrotated shape and is turned by its `data-main-rotation` rule. */
function fitToSlot(div: HTMLElement, slot: HTMLElement, viewport: TextViewport): void {
  const scale = slot.clientWidth / viewport.width;
  const turned = viewport.rotation % 180 !== 0;
  div.style.setProperty('--total-scale-factor', String(scale));
  div.style.width = `${(turned ? viewport.height : viewport.width) * scale}px`;
  div.style.height = `${(turned ? viewport.width : viewport.height) * scale}px`;
}

/** Copy the selection as plain text: the spans are transparent, so a rich-text paste of their
 *  markup would land invisible. */
function copyPlainText(event: ClipboardEvent): void {
  const text = document.getSelection()?.toString();
  if (!text || !event.clipboardData) return;
  event.clipboardData.setData('text/plain', text.replace(/\0/g, ''));
  event.preventDefault();
}

/** Every laid-out text layer → its end-of-content block. */
const layers = new Map<HTMLElement, HTMLElement>();
let listening: AbortController | null = null;
let lastRange: Range | null = null;

function trackSelection(div: HTMLElement, end: HTMLElement): void {
  layers.set(div, end);
  listening ??= listenForSelection();
}

function untrackSelection(div: HTMLElement): void {
  layers.delete(div);
  if (layers.size > 0) return;
  listening?.abort();
  listening = null;
  lastRange = null;
}

function settle(end: HTMLElement, div: HTMLElement): void {
  div.append(end);
  end.style.width = '';
  end.style.height = '';
  end.style.userSelect = '';
  div.classList.remove('selecting');
}

function settleAll(): void {
  layers.forEach(settle);
}

function listenForSelection(): AbortController {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let pointerDown = false;
  document.addEventListener('pointerdown', () => { pointerDown = true; }, options);
  document.addEventListener('pointerup', () => { pointerDown = false; settleAll(); }, options);
  window.addEventListener('blur', () => { pointerDown = false; settleAll(); }, options);
  document.addEventListener('keyup', () => { if (!pointerDown) settleAll(); }, options);
  document.addEventListener('selectionchange', onSelectionChange, options);
  return controller;
}

function onSelectionChange(): void {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) {
    settleAll();
    return;
  }
  const ranges = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));
  for (const [div, end] of layers) {
    if (ranges.some((range) => range.intersectsNode(div))) div.classList.add('selecting');
    else settle(end, div);
  }
  if (nativeSelectionHolds()) return;
  moveEndToSelectionEdge(ranges[0], lastRange);
  lastRange = ranges[0].cloneRange();
}

let selectionHolds: boolean | undefined;

/** Firefox and Chromium 148+ keep a drag selection steady over the end-of-content block as it is. */
function nativeSelectionHolds(): boolean {
  if (selectionHolds !== undefined) return selectionHolds;
  const chromium = /\bChrome\/(\d+)\b/.exec(navigator.userAgent)?.[1];
  selectionHolds = CSS.supports('-moz-user-select', 'none') || (chromium !== undefined && Number(chromium) >= 148);
  return selectionHolds;
}

/** Put the end-of-content block right beside the end of the selection that is moving, so blank
 *  space under the pointer resolves to that spot rather than to the end of the page. */
function moveEndToSelectionEdge(range: Range, previous: Range | null): void {
  const movingStart = previous !== null && (
    range.compareBoundaryPoints(Range.END_TO_END, previous) === 0
    || range.compareBoundaryPoints(Range.START_TO_END, previous) === 0
  );
  const anchor = selectionEdge(range, movingStart);
  const parent = anchor?.parentElement;
  const div = parent?.closest<HTMLElement>('.textLayer');
  const end = div ? layers.get(div) : undefined;
  if (!anchor || !parent || !div || !end) return;
  end.style.width = div.style.width;
  end.style.height = div.style.height;
  end.style.userSelect = 'text';
  parent.insertBefore(end, movingStart ? anchor : anchor.nextSibling);
}

/** The element at the moving end of the selection; an end just before a span's text counts as
 *  the span before it. */
function selectionEdge(range: Range, movingStart: boolean): Node | null {
  const container = movingStart ? range.startContainer : range.endContainer;
  const node = container.nodeType === Node.TEXT_NODE ? container.parentNode : container;
  return node && !movingStart && range.endOffset === 0 ? previousFilledNode(node) : node;
}

/** The nearest node before `node` in document order that has children (a span with its text). */
function previousFilledNode(node: Node): Node | null {
  let current: Node | null = node;
  do {
    while (current && !current.previousSibling) current = current.parentNode;
    current = current?.previousSibling ?? null;
  } while (current && current.childNodes.length === 0);
  return current;
}
