import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import type { PdfDocumentLike, PdfjsLike, PdfLoadingTaskLike, PdfPageLike, PdfRenderTaskLike } from './pdf-preview';
import { pageGeometry, type PageGeometry, type RenderCall, type RenderReply, type RenderRequest, type RenderResults } from './pdf-render-protocol';
import type { PageText, TextLayerClass } from './pdf-text-layer';

// Where pdf.js runs for the PDF viewer. Pages are painted in a render worker of their own
// (`pdf-render-worker.ts`) wherever the engine can, so a page that takes pdf.js most of a second to
// paint no longer freezes the UI; an engine without OffscreenCanvas or worker fonts paints on this
// thread as before. Either way the viewer gets the same `PdfjsLike` of `ViewerPage`s. pdf.js's
// text layer builds DOM, so it always loads here.

/** A page the viewer can paint and lay its text over, wherever pdf.js runs. */
export interface ViewerPage extends PdfPageLike {
  /** Paint the page at `scale` into `canvas`, whose backing store gets `dpr` pixels per CSS pixel. */
  render(canvas: HTMLCanvasElement, scale: number, dpr: number): PdfRenderTaskLike;
  /** The page's text, for its text layer. */
  text(): PageText;
  /** The page left the screen: pdf.js may drop what it keeps for drawing it. */
  release(): void;
}

export interface PdfEngine {
  pdfjs: PdfjsLike<ViewerPage>;
  TextLayer?: TextLayerClass;
}

export async function loadPdfEngine(withText: boolean): Promise<PdfEngine> {
  const [pdfjs, TextLayer] = await Promise.all([pickEngine(), withText ? loadTextLayer() : undefined]);
  return { pdfjs, TextLayer };
}

async function pickEngine(): Promise<PdfjsLike<ViewerPage>> {
  if (typeof OffscreenCanvas !== 'function' || typeof ImageBitmapRenderingContext !== 'function') return localEngine();
  const { default: RenderWorker } = await import('./pdf-render-worker?worker');
  return workerEngine(() => new RenderWorker(), localEngine);
}

async function loadTextLayer(): Promise<TextLayerClass> {
  return (await import('pdfjs-dist/legacy/build/pdf.mjs')).TextLayer;
}

/** pdf.js on this thread, painting straight into the viewer's canvases. */
async function localEngine(): Promise<PdfjsLike<ViewerPage>> {
  const pdfjs = (await import('./pdf-worker')).getPdfjs();
  return {
    getDocument(src) {
      const task = pdfjs.getDocument(src);
      return {
        promise: task.promise.then((doc) => ({ numPages: doc.numPages, getPage: (n: number) => doc.getPage(n).then(localPage) })),
        destroy: () => task.destroy(),
      };
    },
  };
}

function localPage(page: PDFPageProxy): ViewerPage {
  return {
    getViewport: (params) => page.getViewport(params),
    render(canvas, scale, dpr) {
      const viewport = page.getViewport({ scale });
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      return page.render({ canvas, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
    },
    text: () => ({ source: page.streamTextContent(), viewport: { ...pageGeometry(page), scale: 1 } }),
    release: () => { page.cleanup(); },
  };
}

/** What the engine needs of a Worker; tests stand in for one. */
export interface RenderWorkerLike {
  postMessage(message: RenderRequest, transfer: Transferable[]): void;
  onmessage: ((event: MessageEvent<RenderReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
}

/** pdf.js in a render worker per opened document. If the worker cannot paint there (its probe
 *  says no, or it fails to start), the document opens with `fallback` instead. */
export function workerEngine(createWorker: () => RenderWorkerLike, fallback: () => Promise<PdfjsLike<ViewerPage>>): PdfjsLike<ViewerPage> {
  return { getDocument: ({ data }) => new WorkerLoadingTask(new RenderClient(createWorker()), data, fallback) };
}

class WorkerLoadingTask implements PdfLoadingTaskLike<ViewerPage> {
  readonly promise: Promise<PdfDocumentLike<ViewerPage>>;
  private local: PdfLoadingTaskLike<ViewerPage> | null = null;
  private destroyed = false;

  constructor(private readonly client: RenderClient, data: Uint8Array, fallback: () => Promise<PdfjsLike<ViewerPage>>) {
    this.promise = this.load(data, fallback);
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.client.terminate();
    await this.local?.destroy();
  }

  private async load(data: Uint8Array, fallback: () => Promise<PdfjsLike<ViewerPage>>): Promise<PdfDocumentLike<ViewerPage>> {
    const capable = await this.client.call({ op: 'probe' }).result.catch(() => false);
    if (this.destroyed) throw new Error('Loading aborted');
    if (!capable) return this.loadLocally(data, fallback);
    const client = this.client;
    const numPages = await client.call({ op: 'open', data }, [data.buffer as ArrayBuffer]).result;
    return {
      numPages,
      getPage: (n) => client.call({ op: 'page', pageNumber: n }).result.then((geometry) => workerPage(client, n, geometry)),
    };
  }

  private async loadLocally(data: Uint8Array, fallback: () => Promise<PdfjsLike<ViewerPage>>): Promise<PdfDocumentLike<ViewerPage>> {
    this.client.terminate();
    const pdfjs = await fallback();
    if (this.destroyed) throw new Error('Loading aborted');
    this.local = pdfjs.getDocument({ data });
    return this.local.promise;
  }
}

function workerPage(client: RenderClient, pageNumber: number, geometry: PageGeometry): ViewerPage {
  return {
    getViewport: ({ scale }) => ({ width: geometry.width * scale, height: geometry.height * scale }),
    render(canvas, scale, dpr) {
      const { id, result } = client.call({ op: 'draw', pageNumber, scale, dpr });
      return { promise: result.then((bitmap) => showBitmap(canvas, bitmap)), cancel: () => client.cancel(id) };
    },
    text: () => ({ source: streamOf(client.call({ op: 'text', pageNumber }).result), viewport: { ...geometry, scale: 1 } }),
    release: () => client.release(pageNumber),
  };
}

function showBitmap(canvas: HTMLCanvasElement, bitmap: ImageBitmap): void {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('bitmaprenderer');
  if (context) context.transferFromImageBitmap(bitmap);
  else bitmap.close();
}

/** The text layer reads its text from a stream; the worker sends it whole. */
function streamOf(content: Promise<TextContent>): ReadableStream<TextContent> {
  return new ReadableStream({
    start: (controller) => content.then((value) => {
      controller.enqueue(value);
      controller.close();
    }, (error: unknown) => controller.error(error)),
  });
}

interface PendingCall {
  resolve(value: RenderResults[RenderCall['op']]): void;
  reject(error: Error): void;
}

/** Calls into the render worker, each answered once by id. */
class RenderClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();

  constructor(private readonly worker: RenderWorkerLike) {
    worker.onmessage = (event) => this.settle(event.data);
    worker.onerror = () => this.failAll(new Error('PDF render worker failed'));
  }

  call<K extends RenderCall['op']>(call: Extract<RenderCall, { op: K }>, transfer: Transferable[] = []): { id: number; result: Promise<RenderResults[K]> } {
    const id = this.nextId++;
    const result = new Promise<RenderResults[K]>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as PendingCall['resolve'], reject });
    });
    this.worker.postMessage({ ...call, id }, transfer);
    return { id, result };
  }

  /** The call rejects now; its answer is dropped when it comes. */
  cancel(id: number): void {
    this.pending.get(id)?.reject(new Error('Rendering cancelled'));
    this.pending.delete(id);
    this.worker.postMessage({ op: 'cancel', id }, []);
  }

  release(pageNumber: number): void {
    this.worker.postMessage({ op: 'release', pageNumber }, []);
  }

  terminate(): void {
    this.worker.terminate();
    this.failAll(new Error('PDF render worker closed'));
  }

  private settle(reply: RenderReply): void {
    const call = this.pending.get(reply.id);
    this.pending.delete(reply.id);
    if (!call) return dropAnswer(reply);
    if (reply.ok) call.resolve(reply.value);
    else call.reject(new Error(reply.error));
  }

  private failAll(error: Error): void {
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
  }
}

/** An answer nobody waits for any more; a drawn page's pixels are freed now rather than at GC. */
function dropAnswer(reply: RenderReply): void {
  if (reply.ok && typeof ImageBitmap === 'function' && reply.value instanceof ImageBitmap) reply.value.close();
}
