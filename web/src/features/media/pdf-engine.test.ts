import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerEngine, type RenderWorkerLike, type ViewerPage } from './pdf-engine';
import type { PdfjsLike } from './pdf-preview';
import type { RenderReply, RenderRequest } from './pdf-render-protocol';

class FakeBitmap {
  closed = false;
  constructor(readonly width: number, readonly height: number) {}
  close(): void { this.closed = true; }
}

class FakeWorker implements RenderWorkerLike {
  posted: { message: RenderRequest; transfer: Transferable[] }[] = [];
  onmessage: ((event: MessageEvent<RenderReply>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;

  postMessage(message: RenderRequest, transfer: Transferable[]): void { this.posted.push({ message, transfer }); }
  terminate(): void { this.terminated = true; }

  /** The id of the last call of `op`. */
  idOf(op: string): number {
    const call = this.posted.filter(({ message }) => message.op === op).at(-1)?.message;
    if (!call || !('id' in call)) throw new Error(`no ${op} call`);
    return call.id;
  }

  answer(op: string, value: unknown): void {
    this.onmessage?.({ data: { id: this.idOf(op), ok: true, value } } as MessageEvent<RenderReply>);
  }

  fail(op: string, error: string): void {
    this.onmessage?.({ data: { id: this.idOf(op), ok: false, error } } as MessageEvent<RenderReply>);
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const GEOMETRY = { width: 612, height: 792, rotation: 0, rawDims: { pageWidth: 612, pageHeight: 792, pageX: 0, pageY: 0 } };

function fakeCanvas() {
  const context = { transferFromImageBitmap: vi.fn() };
  const canvas = { width: 300, height: 150, getContext: vi.fn(() => context) };
  return { canvas: canvas as unknown as HTMLCanvasElement, context };
}

function setup() {
  vi.stubGlobal('ImageBitmap', FakeBitmap);
  const worker = new FakeWorker();
  const localTask = { promise: Promise.resolve({ numPages: 3, getPage: vi.fn() }), destroy: vi.fn(async () => {}) };
  const local: PdfjsLike<ViewerPage> = { getDocument: vi.fn(() => localTask) };
  const fallback = vi.fn(async () => local);
  const engine = workerEngine(() => worker, fallback);
  return { worker, local, localTask, fallback, engine };
}

/** A document opened in the worker, with page 1 loaded. */
async function openedInWorker() {
  const ctx = setup();
  const data = new Uint8Array([37, 80, 68, 70]);
  const task = ctx.engine.getDocument({ data });
  ctx.worker.answer('probe', true);
  await flush();
  ctx.worker.answer('open', 7);
  const doc = await task.promise;
  const pagePromise = doc.getPage(1);
  ctx.worker.answer('page', GEOMETRY);
  return { ...ctx, data, task, doc, page: await pagePromise };
}

afterEach(() => vi.unstubAllGlobals());

describe('workerEngine', () => {
  it('opens the document in the worker, handing it the bytes', async () => {
    const { worker, data, doc, page, fallback } = await openedInWorker();
    const open = worker.posted.find(({ message }) => message.op === 'open')!;
    expect(open.transfer).toEqual([data.buffer]);
    expect(doc.numPages).toBe(7);
    expect(page.getViewport({ scale: 1.5 })).toEqual({ width: 918, height: 1188 });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('shows a drawn page by handing its bitmap to the canvas', async () => {
    const { worker, page } = await openedInWorker();
    const { canvas, context } = fakeCanvas();
    const render = page.render(canvas, 1.5, 2);
    expect(worker.posted.at(-1)?.message).toMatchObject({ op: 'draw', pageNumber: 1, scale: 1.5, dpr: 2 });
    const bitmap = new FakeBitmap(1836, 2376);
    worker.answer('draw', bitmap);
    await render.promise;
    expect(context.transferFromImageBitmap).toHaveBeenCalledWith(bitmap);
    expect([canvas.width, canvas.height]).toEqual([1836, 2376]);
  });

  it('settles a cancelled draw at once and frees its bitmap when it still arrives', async () => {
    const { worker, page } = await openedInWorker();
    const { canvas, context } = fakeCanvas();
    const render = page.render(canvas, 1.5, 1);
    const id = worker.idOf('draw');
    render.cancel();
    await expect(render.promise).rejects.toThrow('Rendering cancelled');
    expect(worker.posted.at(-1)?.message).toEqual({ op: 'cancel', id });
    const late = new FakeBitmap(918, 1188);
    worker.answer('draw', late);
    expect(late.closed).toBe(true);
    expect(context.transferFromImageBitmap).not.toHaveBeenCalled();
  });

  it('rejects a draw the worker failed', async () => {
    const { worker, page } = await openedInWorker();
    const render = page.render(fakeCanvas().canvas, 1.5, 1);
    worker.fail('draw', 'bad page');
    await expect(render.promise).rejects.toThrow('bad page');
  });

  it('streams a page text the worker extracted', async () => {
    const { worker, page } = await openedInWorker();
    const text = page.text();
    expect(text.viewport).toEqual({ ...GEOMETRY, scale: 1 });
    const content = { items: [], styles: {}, lang: null };
    worker.answer('text', content);
    const reader = (text.source as ReadableStream).getReader();
    expect(await reader.read()).toEqual({ done: false, value: content });
    expect((await reader.read()).done).toBe(true);
  });

  it('asks the worker to let go of a released page', async () => {
    const { worker, page } = await openedInWorker();
    page.release();
    expect(worker.posted.at(-1)?.message).toEqual({ op: 'release', pageNumber: 1 });
  });

  it('falls back to this thread when the worker cannot paint', async () => {
    const { worker, engine, local, localTask, fallback } = setup();
    const data = new Uint8Array([1, 2, 3]);
    const task = engine.getDocument({ data });
    worker.answer('probe', false);
    expect((await task.promise).numPages).toBe(3);
    expect(worker.terminated).toBe(true);
    expect(fallback).toHaveBeenCalledOnce();
    expect(local.getDocument).toHaveBeenCalledWith({ data });
    await task.destroy();
    expect(localTask.destroy).toHaveBeenCalledOnce();
  });

  it('falls back when the worker fails to start', async () => {
    const { worker, engine, fallback } = setup();
    const task = engine.getDocument({ data: new Uint8Array([1]) });
    worker.onerror?.({} as ErrorEvent);
    expect((await task.promise).numPages).toBe(3);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('stops loading when destroyed before the worker answers', async () => {
    const { worker, engine, fallback } = setup();
    const task = engine.getDocument({ data: new Uint8Array([1]) });
    await task.destroy();
    await expect(task.promise).rejects.toThrow();
    expect(worker.terminated).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('fails every waiting call once destroyed', async () => {
    const { task, page } = await openedInWorker();
    const render = page.render(fakeCanvas().canvas, 1.5, 1);
    await task.destroy();
    await expect(render.promise).rejects.toThrow('closed');
  });
});
