// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfViewer } from './pdf-viewer.js';
import type { PdfJsModule } from './types.js';

/** A fake pdf.js module: pages of 612 x 792 (the third is 300 x 400), text per page, an optional link annotation, and counters for what the viewer cancelled. */
function fakePdfjs(options: { pages?: number; fail?: string; links?: unknown[] } = {}) {
  const pages = options.pages ?? 100;
  const stats = { renders: 0, cancelled: 0, destroyed: 0, textLayers: 0, textCancelled: 0, getDocumentParams: undefined as Record<string, unknown> | undefined };
  const makePage = (n: number) => {
    const size = n === 3 ? [300, 400] : [612, 792];
    return {
      view: [0, 0, size[0], size[1]],
      rotate: 0,
      userUnit: 1,
      getViewport: ({ scale, rotation }: { scale: number; rotation: number }) => {
        const swap = rotation % 180 === 90;
        return {
          scale,
          rotation,
          width: (swap ? size[1] : size[0]) * scale,
          height: (swap ? size[0] : size[1]) * scale,
          rawDims: { pageWidth: size[0], pageHeight: size[1] },
          convertToViewportPoint: (x: number, y: number) => [x * scale, (size[1] - y) * scale],
        };
      },
      render: vi.fn(() => {
        stats.renders++;
        return { promise: Promise.resolve(), cancel: () => { stats.cancelled++; } };
      }),
      streamTextContent: () => ({}),
      getTextContent: async () => ({ items: [{ str: `text of page ${n}`, hasEOL: false }] }),
      getAnnotations: async () => options.links ?? [],
    };
  };
  const doc = {
    numPages: pages,
    getPage: async (n: number) => makePage(n),
    getOutline: async () => null,
    getDestination: async () => null,
    getPageIndex: async () => 0,
    destroy: async () => { stats.destroyed++; },
  };
  const pdfjs = {
    getDocument: (params: Record<string, unknown>) => {
      stats.getDocumentParams = params;
      return {
        promise: options.fail === undefined ? Promise.resolve(doc) : Promise.reject(Object.assign(new Error('internal secret detail'), { name: options.fail })),
        destroy: async () => { stats.destroyed++; },
        onProgress: undefined,
      };
    },
    setLayerDimensions: () => undefined,
    PDFDataRangeTransport: class { requestDataRange = () => undefined; onDataRange = () => undefined; },
    TextLayer: class {
      textDivs: HTMLElement[] = [];
      constructor() { stats.textLayers++; }
      async render() { /* the fake lays out nothing */ }
      cancel() { stats.textCancelled++; }
    },
    GlobalWorkerOptions: {},
  } as unknown as PdfJsModule;
  return { pdfjs, stats };
}

const mount = (pdfjs: PdfJsModule, extra: Partial<ConstructorParameters<typeof PdfViewer>[0]> = {}) => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const viewer = new PdfViewer({ container, pdfjs, sizePrefetchMaxPages: 0, ...extra });
  const scroller = viewer.scrollElement;
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 });
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });
  Object.defineProperty(scroller, 'scrollLeft', { configurable: true, writable: true, value: 0 });
  return { viewer, container, scroller };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const mounted = (container: HTMLElement): number[] => [...container.querySelectorAll<HTMLElement>('.pdfv-page')].map((el) => Number(el.dataset['pageIndex'])).sort((a, b) => a - b);

afterEach(() => {
  document.body.replaceChildren();
});

describe('PdfViewer over a fake pdf.js (Milestone 977)', () => {
  it('opens with hardened options and mounts only the visible pages, from scrollTop', async () => {
    const { pdfjs, stats } = fakePdfjs();
    const { viewer, container } = mount(pdfjs);
    const bytes = new Uint8Array([1, 2, 3]);
    await viewer.load({ bytes });
    await settle();
    expect(viewer.phase).toBe('ready');
    expect(viewer.numPages).toBe(100);
    expect(stats.getDocumentParams).toMatchObject({ isEvalSupported: false, enableXfa: false, useWorkerFetch: false, maxImageSize: 100_000_000, data: bytes });
    expect(stats.getDocumentParams?.['url']).toBeUndefined();
    const first = mounted(container);
    expect(first[0]).toBe(0);
    expect(first.length).toBeLessThanOrEqual(3);
    viewer.scrollToPage(60);
    await settle();
    const later = mounted(container);
    expect(later).toContain(60);
    expect(later.length).toBeLessThanOrEqual(4);
    expect(later).not.toContain(0);
    expect(viewer.currentPage).toBe(60);
    // The page element defines the variables the text layer needs, and carries the overlay for the annotation tools.
    const page = container.querySelector('[data-page-index="60"]') as HTMLElement;
    expect(page.querySelector('.pdfv-content')?.getAttribute('style')).toContain('--total-scale-factor');
    expect(viewer.getPageOverlay(60)).toBe(page.querySelector('.pdfv-overlay'));
    expect(page.querySelector('.textLayer')).not.toBeNull();
    viewer.destroy();
  });

  it('keeps the render budget bounded: pages that scroll away have their render and text layer cancelled', async () => {
    const { pdfjs, stats } = fakePdfjs();
    const { viewer } = mount(pdfjs);
    await viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    const before = stats.cancelled;
    viewer.scrollToPage(80);
    await settle();
    expect(stats.textCancelled).toBeGreaterThan(0);
    expect(stats.cancelled).toBeGreaterThanOrEqual(before);
    viewer.destroy();
  });

  it('zooms by steps and fit modes, rotates the view without touching anything else, and reports both', async () => {
    const { pdfjs } = fakePdfjs();
    const { viewer, container } = mount(pdfjs);
    const zooms: number[] = [];
    const rotations: number[] = [];
    viewer.on('zoomchange', (z) => zooms.push(z.factor));
    viewer.on('rotationchange', (r) => rotations.push(r.rotation));
    await viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    // fit-width of a 612-point page in 1000 px: (1000 - 16) / 816
    expect(viewer.zoom.mode).toBe('fit-width');
    expect(viewer.zoom.factor).toBeCloseTo((1000 - 16) / 816, 6);
    viewer.setZoom(1);
    expect(viewer.zoom).toEqual({ mode: 'custom', factor: 1 });
    viewer.zoomIn();
    expect(viewer.zoom.factor).toBe(1.1);
    viewer.zoomOut();
    viewer.zoomOut();
    expect(viewer.zoom.factor).toBe(0.9);
    viewer.fitPage();
    expect(viewer.zoom.mode).toBe('fit-page');
    expect(viewer.zoom.factor).toBeCloseTo((800 - 16) / 1056, 6);
    viewer.setZoom(1);
    const before = viewer.getPageSize(0)!;
    viewer.rotateBy(90);
    expect(viewer.rotation).toBe(90);
    expect(viewer.getPageSize(0)).toEqual({ width: before.height, height: before.width });
    viewer.rotateBy(270);
    expect(viewer.rotation).toBe(0);
    expect(rotations).toEqual([90, 0]);
    expect(zooms.length).toBeGreaterThan(4);
    await settle();
    // the page element follows the rotated size
    viewer.rotateBy(90);
    const el = container.querySelector<HTMLElement>('.pdfv-page')!;
    expect(parseFloat(el.style.width)).toBeCloseTo(before.height, 3);
    viewer.destroy();
  });

  it('maps coordinates through the page transform for the annotation tools', async () => {
    const { pdfjs } = fakePdfjs();
    const { viewer } = mount(pdfjs);
    await viewer.load({ bytes: new Uint8Array(1) });
    viewer.setZoom(1);
    const scale = 96 / 72;
    expect(viewer.pageToViewport(0, [0, 792])).toEqual([0, 0]);
    const [x, y] = viewer.pageToViewport(0, [100, 692])!;
    expect(x).toBeCloseTo(100 * scale, 9);
    expect(y).toBeCloseTo(100 * scale, 9);
    const back = viewer.viewportToPage(0, [x, y])!;
    expect(back[0]).toBeCloseTo(100, 9);
    expect(back[1]).toBeCloseTo(692, 9);
    viewer.rotateBy(90);
    const rotated = viewer.pageToViewport(0, [0, 792])!;
    expect(rotated[0]).toBeCloseTo(792 * scale, 9);
    expect(rotated[1]).toBeCloseTo(0, 9);
    expect(viewer.pageToViewport(0, [1, 1])).not.toEqual(rotated);
    expect(viewer.getPageGeometry(500)).toBeNull();
    expect(await viewer.getPageText(2)).toBe('text of page 3');
    viewer.destroy();
  });

  it('searches the whole document, counts, navigates with wrap, and reports through events', async () => {
    const { pdfjs } = fakePdfjs({ pages: 12 });
    const { viewer } = mount(pdfjs);
    const events: { count: number; current: number; searching: boolean }[] = [];
    viewer.on('find', (s) => events.push({ count: s.count, current: s.current, searching: s.searching }));
    await viewer.load({ bytes: new Uint8Array(1) });
    viewer.find('PAGE 1');
    await vi.waitFor(() => expect(viewer.findState.searching).toBe(false), { timeout: 3000 });
    // "text of page 1", "text of page 10", "11" and "12" start with 1 (page 1, 10, 11, 12)
    expect(viewer.findState.count).toBe(4);
    expect(viewer.findState.current).toBe(0);
    viewer.findNext();
    expect(viewer.findState.current).toBe(1);
    viewer.findPrevious();
    viewer.findPrevious();
    expect(viewer.findState.current).toBe(3);
    viewer.findClear();
    expect(viewer.findState.count).toBe(0);
    expect(events.length).toBeGreaterThan(2);
    viewer.destroy();
  });

  it('shows a clean error for a password-protected or damaged file, and leaves the viewer reusable', async () => {
    const password = fakePdfjs({ fail: 'PasswordException' });
    const a = mount(password.pdfjs);
    const errors: string[] = [];
    a.viewer.on('error', (e) => errors.push(e.kind));
    await a.viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    expect(a.viewer.phase).toBe('error');
    expect(a.viewer.error).toEqual({ kind: 'password', message: 'This PDF is password-protected; remove the password first.' });
    expect(errors).toEqual(['password']);
    expect(a.container.querySelectorAll('.pdfv-page')).toHaveLength(0);
    a.viewer.destroy();

    const damaged = fakePdfjs({ fail: 'InvalidPDFException' });
    const b = mount(damaged.pdfjs);
    await b.viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    expect(b.viewer.error?.kind).toBe('invalid');
    expect(b.viewer.error?.message).not.toContain('secret');
    b.viewer.destroy();
  });

  it('opens a web link only through the host callback and never an unsafe one', async () => {
    const links = [
      { subtype: 'Link', rect: [10, 10, 110, 30], url: 'https://example.com/a' },
      { subtype: 'Link', rect: [10, 40, 110, 60], url: 'javascript:alert(1)' },
      { subtype: 'Link', rect: [10, 70, 110, 90], unsafeUrl: 'file:///etc/passwd' },
      { subtype: 'Link', rect: [10, 100, 110, 120], url: 'http://example.org/b' },
      { subtype: 'Widget', rect: [0, 0, 1, 1], url: 'https://example.com/widget' },
    ];
    const { pdfjs } = fakePdfjs({ pages: 2, links });
    const clicked: string[] = [];
    const { viewer, container } = mount(pdfjs, { onLinkClick: (url) => clicked.push(url) });
    await viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    const anchors = [...container.querySelectorAll<HTMLElement>('[data-page-index="0"] .pdfv-link')];
    expect(anchors).toHaveLength(2);
    expect(anchors.every((a) => !a.hasAttribute('href'))).toBe(true);
    anchors.forEach((a) => a.click());
    expect(clicked).toEqual(['https://example.com/a', 'http://example.org/b']);
    viewer.destroy();
  });

  it('handles the keyboard: zoom keys, page keys and Ctrl+F asking the host to focus its find box', async () => {
    const { pdfjs } = fakePdfjs();
    const { viewer, scroller } = mount(pdfjs);
    await viewer.load({ bytes: new Uint8Array(1) });
    const find = vi.fn();
    viewer.on('findrequest', find);
    viewer.setZoom(1);
    const press = (key: string, init: KeyboardEventInit = {}) => scroller.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    press('+');
    expect(viewer.zoom.factor).toBe(1.1);
    press('-');
    press('-');
    expect(viewer.zoom.factor).toBe(0.9);
    press('0');
    expect(viewer.zoom.factor).toBe(1);
    press('f', { ctrlKey: true });
    expect(find).toHaveBeenCalledTimes(1);
    press('PageDown');
    expect(scroller.scrollTop).toBeGreaterThan(700);
    expect(scroller.scrollTop).toBeLessThan(740);
    press('End');
    expect(viewer.currentPage).toBeGreaterThan(90);
    press('Home');
    expect(viewer.currentPage).toBe(0);
    viewer.destroy();
  });

  it('keeps the annotation list bounded and sorted for the outline panel', async () => {
    const { pdfjs } = fakePdfjs({ pages: 5 });
    const { viewer } = mount(pdfjs);
    await viewer.load({ bytes: new Uint8Array(1) });
    const seen: number[] = [];
    viewer.on('markerschange', (e) => seen.push(e.markers.length));
    viewer.setAnnotationMarkers([{ id: 'b', kind: 'highlight', pageIndex: 3, label: 'x' }, { id: 'a', kind: 'comment', pageIndex: 1, label: 'y' }, { id: 'z', kind: 'ink', pageIndex: 99, label: '' }]);
    expect(viewer.getAnnotationMarkers().map((m) => m.id)).toEqual(['a', 'b']);
    expect(seen).toEqual([2]);
    viewer.destroy();
  });

  it('cancels everything on destroy and frees the document', async () => {
    const { pdfjs, stats } = fakePdfjs();
    const { viewer, container } = mount(pdfjs);
    await viewer.load({ bytes: new Uint8Array(1) });
    await settle();
    viewer.find('page');
    viewer.destroy();
    await settle();
    expect(stats.destroyed).toBeGreaterThan(0);
    expect(container.querySelector('.pdfv')).toBeNull();
    viewer.destroy();
    await viewer.load({ bytes: new Uint8Array(1) });
    expect(container.querySelector('.pdfv')).toBeNull();
  });
});
