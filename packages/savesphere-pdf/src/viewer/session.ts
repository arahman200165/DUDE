/**
 * The pdf.js document behind the viewer, with no DOM (32-SS4, Milestone 977, PD-225): opening bytes or a range source with the hardened options, pages, their geometry, cached text, the outline and
 * destination resolution. The viewer renders; this reads. A spec runs it over the legacy pdf.js build in Node.
 */
import { mapPdfError, pdfError, type PdfViewerError } from './errors.js';
import type { PageGeometry } from './coordinates.js';
import { buildPageTextIndex, type PageTextIndex } from './find.js';
import { buildOutline, type DestinationTarget, type OutlineNode, type PdfOutlineItem } from './outline.js';
import type { PdfDocumentProxy, PdfJsModule, PdfPageProxy, PdfSource } from './types.js';

export const SESSION_LIMITS = {
  /** Pages the viewer will open (the annotation layer covers 10,000). */
  maxPages: 10_000,
  /** Characters of cached page text kept at once. */
  maxCachedTextChars: 8_000_000,
  /** The default for pdf.js's `maxImageSize` (pixels of one image). */
  maxImagePixels: 100_000_000,
} as const;

export interface OpenOptions {
  maxImageSize?: number;
  onProgress?: (loaded: number, total: number | undefined) => void;
  /** Called once when a range read fails after the document opened. */
  onTransferError?: (error: unknown) => void;
}

/** A failure to open: a closed kind with a fixed sentence. */
export class PdfOpenError extends Error {
  constructor(readonly detail: PdfViewerError) {
    super(detail.message);
    this.name = 'PdfOpenError';
  }
}

export class PdfDocumentSession {
  private readonly textCache = new Map<number, PageTextIndex>();
  private cachedChars = 0;
  private outlineCache: Promise<OutlineNode[]> | null = null;
  private destroyed = false;

  private constructor(
    readonly pdfjs: PdfJsModule,
    readonly doc: PdfDocumentProxy,
    private readonly task: { destroy(): Promise<void> },
  ) {}

  /** Opens a document, or throws a `PdfOpenError`. pdf.js runs with eval off, XFA off, no worker fetch of its own, quiet logging and an image-size ceiling; scripting is never loaded. */
  static async open(pdfjs: PdfJsModule, source: PdfSource, options: OpenOptions = {}): Promise<PdfDocumentSession> {
    const params: Record<string, unknown> = {
      isEvalSupported: false,
      enableXfa: false,
      useWorkerFetch: false,
      stopAtErrors: false,
      verbosity: 0,
      maxImageSize: options.maxImageSize ?? SESSION_LIMITS.maxImagePixels,
    };
    if ('bytes' in source) {
      params['data'] = source.bytes instanceof Uint8Array ? source.bytes : new Uint8Array(source.bytes);
    } else {
      const range = source.range;
      const transport = new pdfjs.PDFDataRangeTransport(range.length, range.initialData ?? null);
      transport.requestDataRange = (begin: number, end: number) => {
        range.readRange(begin, end).then(
          (chunk) => transport.onDataRange(begin, chunk),
          (error) => options.onTransferError?.(error),
        );
      };
      params['range'] = transport;
      params['length'] = range.length;
      if (range.rangeChunkSize !== undefined) params['rangeChunkSize'] = range.rangeChunkSize;
      params['disableAutoFetch'] = true;
    }
    const task = pdfjs.getDocument(params as never);
    if (options.onProgress !== undefined) {
      task.onProgress = (p: { loaded: number; total?: number }) => options.onProgress?.(p.loaded, p.total);
    }
    let doc: PdfDocumentProxy;
    try {
      doc = await task.promise;
    } catch (error) {
      await task.destroy().catch(() => undefined);
      throw new PdfOpenError(mapPdfError(error));
    }
    if (!Number.isInteger(doc.numPages) || doc.numPages < 1) {
      await task.destroy().catch(() => undefined);
      throw new PdfOpenError(pdfError('invalid'));
    }
    if (doc.numPages > SESSION_LIMITS.maxPages) {
      await task.destroy().catch(() => undefined);
      throw new PdfOpenError(pdfError('too-large'));
    }
    return new PdfDocumentSession(pdfjs, doc, task);
  }

  get numPages(): number {
    return this.doc.numPages;
  }

  /** 0-based. */
  getPage(pageIndex: number): Promise<PdfPageProxy> {
    return this.doc.getPage(pageIndex + 1);
  }

  geometryOf(page: PdfPageProxy): PageGeometry {
    const view = page.view;
    return { view: [view[0], view[1], view[2], view[3]], rotate: page.rotate, userUnit: page.userUnit };
  }

  async getGeometry(pageIndex: number): Promise<PageGeometry> {
    return this.geometryOf(await this.getPage(pageIndex));
  }

  /** The page's text and the item offsets (cached, within a character budget). */
  async getPageTextIndex(pageIndex: number): Promise<PageTextIndex> {
    const cached = this.textCache.get(pageIndex);
    if (cached !== undefined) return cached;
    const page = await this.getPage(pageIndex);
    const content = await page.getTextContent();
    const index = buildPageTextIndex(content.items as { str?: unknown; hasEOL?: unknown }[]);
    if (this.destroyed) return index;
    this.textCache.set(pageIndex, index);
    this.cachedChars += index.text.length;
    for (const key of this.textCache.keys()) {
      if (this.cachedChars <= SESSION_LIMITS.maxCachedTextChars || key === pageIndex) break;
      this.cachedChars -= this.textCache.get(key)?.text.length ?? 0;
      this.textCache.delete(key);
    }
    return index;
  }

  async getPageText(pageIndex: number): Promise<string> {
    return (await this.getPageTextIndex(pageIndex)).text;
  }

  /** A named or explicit PDF destination as a page and hints; null when it points nowhere. */
  async resolveDestination(dest: unknown): Promise<DestinationTarget | null> {
    let explicit: unknown = dest;
    if (typeof dest === 'string') explicit = await this.doc.getDestination(dest);
    if (!Array.isArray(explicit) || explicit.length < 2) return null;
    const [where, mode, ...args] = explicit as [unknown, unknown, ...unknown[]];
    let pageIndex: number;
    if (typeof where === 'number' && Number.isInteger(where)) pageIndex = where;
    else if (typeof where === 'object' && where !== null) pageIndex = await this.doc.getPageIndex(where as never);
    else return null;
    if (pageIndex < 0 || pageIndex >= this.numPages) return null;
    const fit = typeof mode === 'object' && mode !== null && 'name' in mode ? String((mode as { name: unknown }).name) : 'Fit';
    const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    switch (fit) {
      case 'XYZ':
        return { pageIndex, x: num(args[0]), y: num(args[1]), zoom: num(args[2]) && num(args[2])! > 0 ? num(args[2]) : null, fit };
      case 'FitH':
      case 'FitBH':
        return { pageIndex, x: null, y: num(args[0]), zoom: null, fit };
      case 'FitV':
      case 'FitBV':
        return { pageIndex, x: num(args[0]), y: null, zoom: null, fit };
      case 'FitR':
        return { pageIndex, x: num(args[0]), y: num(args[3]), zoom: null, fit };
      default:
        return { pageIndex, x: null, y: null, zoom: null, fit };
    }
  }

  /** The PDF's own outline as a tree with pages resolved (cached); empty when it has none or cannot be read. */
  outline(): Promise<OutlineNode[]> {
    this.outlineCache ??= (async () => {
      try {
        const items = (await this.doc.getOutline()) as PdfOutlineItem[] | null;
        return await buildOutline(items, (dest) => this.resolveDestination(dest));
      } catch {
        return [];
      }
    })();
    return this.outlineCache;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.textCache.clear();
    this.cachedChars = 0;
    await this.task.destroy().catch(() => undefined);
  }
}
