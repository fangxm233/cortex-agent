import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';

// The messages between the viewer and its PDF render worker (`pdf-render-worker.ts`). Every call
// carries an id and is answered once with that id; `cancel` and `release` are one-way.

/** A page's size and orientation at scale 1 — what the viewer lays the page and its text out by. */
export interface PageGeometry {
  width: number;
  height: number;
  rotation: number;
  rawDims: { pageWidth: number; pageHeight: number; pageX: number; pageY: number };
}

export function pageGeometry(page: PDFPageProxy): PageGeometry {
  const { width, height, rotation, rawDims } = page.getViewport({ scale: 1 });
  return { width, height, rotation, rawDims: rawDims as PageGeometry['rawDims'] };
}

export type RenderCall =
  | { op: 'probe' }
  | { op: 'open'; data: Uint8Array }
  | { op: 'page'; pageNumber: number }
  | { op: 'draw'; pageNumber: number; scale: number; dpr: number }
  | { op: 'text'; pageNumber: number };

/** What each call answers with. */
export interface RenderResults {
  /** Whether this engine can paint pages in a worker at all. */
  probe: boolean;
  /** The opened document's page count. */
  open: number;
  page: PageGeometry;
  draw: ImageBitmap;
  text: TextContent;
}

export type RenderRequest =
  | (RenderCall & { id: number })
  | { op: 'cancel'; id: number }
  | { op: 'release'; pageNumber: number };

export type RenderReply =
  | { id: number; ok: true; value: RenderResults[RenderCall['op']] }
  | { id: number; ok: false; error: string };
