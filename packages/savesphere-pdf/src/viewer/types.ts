import type * as PdfJs from 'pdfjs-dist';
import type { Anchor } from '../types.js';
import type { PageTransform } from './coordinates.js';
import type { FindState } from './find.js';
import type { PdfViewerError } from './errors.js';
import type { AnnotationMarker } from './outline.js';

/** The pdf.js module the host imported (the modern build on the web, the legacy build with a classic worker on Android). The viewer never imports pdf.js itself, so the host decides the build and the chunk. */
export type PdfJsModule = typeof PdfJs;
export type PdfDocumentProxy = PdfJs.PDFDocumentProxy;
export type PdfPageProxy = PdfJs.PDFPageProxy;

/** A range-readable source (the Android interceptor, an HTTP range reader): the length is known up front and ranges are read on demand. */
export interface PdfRangeSource {
  length: number;
  /** The first bytes when the host already has them (a header chunk), else absent. */
  initialData?: Uint8Array;
  rangeChunkSize?: number;
  /** Reads bytes `[begin, end)`; rejects when the transfer failed (the viewer then reports an error). */
  readRange(begin: number, end: number): Promise<Uint8Array>;
}

/** What to open: the bytes in memory (the buffer is handed to pdf.js, which transfers it to its worker: the caller must not use it afterwards), or a range source. */
export type PdfSource = { bytes: Uint8Array | ArrayBuffer } | { range: PdfRangeSource };

export interface PdfViewerOptions {
  /** The element the viewer fills (it becomes `position: relative`; give it a height). */
  container: HTMLElement;
  pdfjs: PdfJsModule;
  /** Called when the reader clicks a link to a web address (http or https only); the host decides what opening means. Without it a link click does nothing. */
  onLinkClick?: (url: string) => void;
  /** Accessible name of the scrolling region. */
  label?: string;
  /** The most pixels one page canvas may have (the render scale drops to fit; default 16,777,216). */
  maxCanvasPixels?: number;
  /** The most pixels of one image pdf.js will decode (default 100,000,000). */
  maxImageSize?: number;
  /** Pages kept rendered above and below the visible ones (default 1). */
  overscanPages?: number;
  /** Read every page's size in the background for an exact scrollbar, up to this many pages (default 400; a larger document keeps the first page's size for pages not yet seen). */
  sizePrefetchMaxPages?: number;
}

export type ZoomMode = 'custom' | 'fit-width' | 'fit-page';

export interface ZoomState {
  mode: ZoomMode;
  /** The factor, 1 is 100 %. */
  factor: number;
}

export type ViewerPhase = 'idle' | 'loading' | 'ready' | 'error';

/** A rendered page, handed to the host so it can draw its own layer (M978's annotations) in the overlay. */
export interface PageRenderEvent {
  pageIndex: number;
  /** The page element (the viewport origin). */
  element: HTMLElement;
  /** An empty layer above the canvas, the text layer and the links, sized to the page; the host owns what it draws here. `pointer-events` is `none` until the host turns it on. */
  overlay: HTMLElement;
  /** User space to viewport pixels for this rendering. */
  transform: PageTransform;
}

export interface PdfViewerEvents {
  documentloaded: { numPages: number };
  pagechange: { pageIndex: number; numPages: number };
  zoomchange: ZoomState & { scale: number };
  rotationchange: { rotation: number };
  error: PdfViewerError;
  find: FindState;
  /** The reader pressed Ctrl+F (or Cmd+F) inside the viewer: the host should focus its find box. */
  findrequest: Record<string, never>;
  pagerender: PageRenderEvent;
  pageunrender: { pageIndex: number };
  markerschange: { markers: readonly AnnotationMarker[] };
  outlineloaded: { hasOutline: boolean };
  /** The page sizes became known (the scroll height changed). */
  layoutchange: Record<string, never>;
}

export type PdfViewerEventName = keyof PdfViewerEvents;

/** `selectionToAnchor()` answers this shape. */
export type SelectionAnchor = Anchor;
