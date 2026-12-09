import './pdf-render-worker-env';
import 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
import { getDocument, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pageGeometry, type RenderCall, type RenderReply, type RenderRequest, type RenderResults } from './pdf-render-protocol';

// The PDF viewer's render worker: pdf.js runs here whole — its core (which registers itself as the
// in-thread "fake worker" on import) and its canvas painter — and every drawn page goes back to the
// viewer as an ImageBitmap. Painting is what froze the UI: one canvas operation of a page with a
// mesh shading or a soft mask can keep pdf.js busy for most of a second, and pdf.js cannot split it.
// Fonts load into the worker's own FontFaceSet; an engine without one (or without OffscreenCanvas)
// answers the probe with false and the viewer paints on its own thread instead.

/** pdf.js makes its scratch canvases through this; the default makes DOM canvases. */
class OffscreenCanvasFactory {
  create(width: number, height: number): { canvas: OffscreenCanvas; context: OffscreenCanvasRenderingContext2D | null } {
    const canvas = new OffscreenCanvas(width, height);
    return { canvas, context: canvas.getContext('2d', { willReadFrequently: true }) };
  }

  reset(entry: { canvas: OffscreenCanvas }, width: number, height: number): void {
    entry.canvas.width = width;
    entry.canvas.height = height;
  }

  destroy(entry: { canvas: OffscreenCanvas | null; context: unknown }): void {
    if (entry.canvas) entry.canvas.width = entry.canvas.height = 0;
    entry.canvas = null;
    entry.context = null;
  }
}

/** pdf.js's default filters are SVG in a document, which a worker has none of; "none" sends it
 *  down the canvas-only fallbacks it also takes under Node. */
class NoFilterFactory {
  addFilter(): string { return 'none'; }
  addHCMFilter(): string { return 'none'; }
  addAlphaFilter(): string { return 'none'; }
  addLuminosityFilter(): string { return 'none'; }
  addKnockoutFilter(): string { return 'none'; }
  addHighlightHCMFilter(): string { return 'none'; }
  addSelectionHCMFilter(): string { return 'none'; }
  addSelectionFilter(): string { return 'none'; }
  createSelectionStyle(): null { return null; }
  destroy(): void {}
}

let doc: PDFDocumentProxy | null = null;
/** Draws under way, by call id; null while the page is still loading. */
const draws = new Map<number, RenderTask | null>();

function opened(): PDFDocumentProxy {
  if (!doc) throw new Error('No document is open');
  return doc;
}

function supported(): boolean {
  return typeof OffscreenCanvas === 'function' && 'fonts' in self && typeof FontFace === 'function'
    && new OffscreenCanvas(1, 1).getContext('2d') !== null;
}

async function open(data: Uint8Array): Promise<number> {
  doc = await getDocument({
    data,
    // The font loader only uses the document's FontFaceSet, which a worker scope has as well.
    ownerDocument: self as unknown as Document,
    CanvasFactory: OffscreenCanvasFactory,
    FilterFactory: NoFilterFactory,
  }).promise;
  return doc.numPages;
}

async function draw(id: number, pageNumber: number, scale: number, dpr: number): Promise<ImageBitmap> {
  draws.set(id, null);
  try {
    const page = await opened().getPage(pageNumber);
    if (!draws.has(id)) throw new Error('Rendering cancelled');
    const viewport = page.getViewport({ scale });
    const canvas = new OffscreenCanvas(Math.floor(viewport.width * dpr), Math.floor(viewport.height * dpr));
    // pdf.js decides image smoothing by the screen's pixel ratio, which a worker does not know.
    (globalThis as { devicePixelRatio?: number }).devicePixelRatio = dpr;
    const task = page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
    draws.set(id, task);
    await task.promise;
    return canvas.transferToImageBitmap();
  } finally {
    draws.delete(id);
  }
}

type Handlers = { [K in RenderCall['op']]: (call: Extract<RenderCall, { op: K }> & { id: number }) => Promise<RenderResults[K]> };

const handlers: Handlers = {
  probe: async () => supported(),
  open: ({ data }) => open(data),
  page: async ({ pageNumber }) => pageGeometry(await opened().getPage(pageNumber)),
  draw: ({ id, pageNumber, scale, dpr }) => draw(id, pageNumber, scale, dpr),
  text: async ({ pageNumber }) => (await opened().getPage(pageNumber)).getTextContent(),
};

async function answer(call: RenderCall & { id: number }): Promise<void> {
  let reply: RenderReply;
  try {
    const handler = handlers[call.op] as (call: RenderCall & { id: number }) => Promise<RenderResults[RenderCall['op']]>;
    reply = { id: call.id, ok: true, value: await handler(call) };
  } catch (error) {
    reply = { id: call.id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const transfer = reply.ok && reply.value instanceof ImageBitmap ? [reply.value] : [];
  self.postMessage(reply, { transfer });
}

function cancel(id: number): void {
  draws.get(id)?.cancel();
  draws.delete(id);
}

/** The viewer dropped the page: let go of its operator list until it is drawn again. */
function release(pageNumber: number): void {
  doc?.getPage(pageNumber).then((page) => page.cleanup(), () => {});
}

self.addEventListener('message', (event: MessageEvent<RenderRequest>) => {
  const request = event.data;
  if (request.op === 'cancel') cancel(request.id);
  else if (request.op === 'release') release(request.pageNumber);
  else void answer(request);
});
