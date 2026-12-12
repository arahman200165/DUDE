import { Component, DestroyRef, ElementRef, Injector, afterNextRender, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { flattenOutline, groupMarkersByPage, type AnnotationMarker, type OutlineNode, type PdfViewer, type PdfViewerError, type ThumbnailStrip } from '@dude-devtools/savesphere-pdf/viewer';
import type { PreviewBackground } from '@dude-devtools/tool-engine/shared/components/preview-background/preview-background-style';
import { PDF_RUNTIME_LOADER, type PdfRuntime } from '../../../core/savesphere/pdf/savesphere-pdf-runtime';
import { PreviewBackgroundChips, PreviewBackgroundTarget } from '../../../shared/components/preview-background/preview-background';

type PanelTab = 'pages' | 'outline' | 'annotations';

/** Debounce of the find box, so a search starts when the reader pauses. */
const FIND_DEBOUNCE_MS = 200;

/**
 * The PDF reader of the SaveSphere viewer (32-SS4, Milestone 977, PD-225): a toolbar (page n of N, zoom, fit width and page, rotate, find with next, previous and a live count, the outline panel
 * toggle, the preview background) over the framework-free `PdfViewer` of `@dude-devtools/savesphere-pdf/viewer`, and the outline panel (page thumbnails, the PDF's own outline, the owner's
 * annotations, each of which jumps to its place). It renders only what the viewer reports and never touches the PDF; the bytes arrive as an input, already fetched with the owner's credentials. pdf.js,
 * the viewer and the worker load lazily (`PDF_RUNTIME_LOADER`) when this component starts, so they are separate chunks. The document is framed with the shared preview-background primitive, so it
 * keeps its own colors in every theme.
 */
@Component({
  selector: 'app-savesphere-pdf-reader',
  imports: [PreviewBackgroundChips, PreviewBackgroundTarget],
  templateUrl: './savesphere-pdf-reader.html',
})
export class SaveSpherePdfReader {
  readonly bytes = input.required<Uint8Array>();
  readonly fileName = input('document.pdf');

  private readonly loader = inject(PDF_RUNTIME_LOADER);
  private readonly injector = inject(Injector);
  private readonly frame = viewChild<ElementRef<HTMLElement>>('frame');
  private readonly thumbHost = viewChild<ElementRef<HTMLElement>>('thumbHost');
  private readonly findInput = viewChild<ElementRef<HTMLInputElement>>('findInput');

  protected readonly runtimeState = signal<'loading' | 'ready' | 'failed'>('loading');
  protected readonly phase = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly error = signal<PdfViewerError | null>(null);
  protected readonly page = signal(0);
  protected readonly pages = signal(0);
  protected readonly zoomPercent = signal(100);
  protected readonly zoomMode = signal<'custom' | 'fit-width' | 'fit-page'>('fit-width');
  protected readonly rotation = signal(0);
  protected readonly find = signal({ query: '', count: 0, current: -1, searching: false, truncated: false });
  protected readonly panelOpen = signal(false);
  protected readonly tab = signal<PanelTab>('pages');
  protected readonly outline = signal<readonly OutlineNode[]>([]);
  protected readonly collapsed = signal<ReadonlySet<string>>(new Set());
  protected readonly markers = signal<readonly AnnotationMarker[]>([]);
  protected readonly background = signal<PreviewBackground>('theme');
  /** A web link the reader clicked: shown with its address and opened only on a second, explicit click. */
  protected readonly pendingLink = signal<string | null>(null);

  protected readonly outlineRows = computed(() => flattenOutline(this.outline(), this.collapsed()));
  protected readonly markerGroups = computed(() => groupMarkersByPage(this.markers()));
  protected readonly ready = computed(() => this.runtimeState() === 'ready' && this.phase() === 'ready');
  protected readonly findText = computed(() => {
    const f = this.find();
    if (f.query === '') return '';
    if (f.count === 0) return f.searching ? 'Searching…' : 'No matches';
    return `${f.current + 1} of ${f.count}${f.truncated ? '+' : ''}${f.searching ? ' …' : ''}`;
  });
  protected readonly failedMessage = 'The PDF viewer could not be loaded. Check your connection, then reload the page. The file is untouched and can still be downloaded.';

  private runtime: PdfRuntime | null = null;
  private viewer: PdfViewer | null = null;
  private strip: ThumbnailStrip | null = null;
  private disposeViewer: (() => void) | null = null;
  private findTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  constructor() {
    afterNextRender(() => void this.start(), { injector: this.injector });
    effect(() => {
      const host = this.thumbHost()?.nativeElement;
      const wanted = this.panelOpen() && this.tab() === 'pages' && this.ready();
      untracked(() => {
        this.strip?.destroy();
        this.strip = null;
        const runtime = this.runtime;
        if (wanted && host !== undefined && runtime !== null && this.viewer !== null) {
          this.strip = new runtime.ThumbnailStrip({ container: host, viewer: this.viewer, label: (i) => `Go to page ${i + 1}` });
          this.strip.revealCurrent();
        }
      });
    });
    inject(DestroyRef).onDestroy(() => this.teardown());
  }

  private async start(): Promise<void> {
    const container = this.frame()?.nativeElement;
    if (container === undefined) return;
    let runtime: PdfRuntime;
    try {
      runtime = await this.loader();
    } catch {
      if (!this.destroyed) this.runtimeState.set('failed');
      return;
    }
    if (this.destroyed) return;
    this.runtime = runtime;
    const { viewer, dispose } = runtime.createViewer({ container, label: `PDF: ${this.fileName()}`, onLinkClick: (url) => this.pendingLink.set(url) });
    this.viewer = viewer;
    this.disposeViewer = dispose;
    this.runtimeState.set('ready');
    viewer.on('documentloaded', ({ numPages }) => {
      this.pages.set(numPages);
      this.phase.set('ready');
      void viewer.getOutline().then((nodes) => { if (!this.destroyed) this.outline.set(nodes); });
    });
    viewer.on('pagechange', ({ pageIndex }) => this.page.set(pageIndex));
    viewer.on('zoomchange', (z) => {
      this.zoomPercent.set(Math.round(z.factor * 100));
      this.zoomMode.set(z.mode);
    });
    viewer.on('rotationchange', ({ rotation }) => this.rotation.set(rotation));
    viewer.on('error', (e) => {
      this.error.set(e);
      this.phase.set('error');
    });
    viewer.on('find', (s) => this.find.set({ query: s.query, count: s.count, current: s.current, searching: s.searching, truncated: s.truncated }));
    viewer.on('findrequest', () => this.focusFind());
    viewer.on('markerschange', ({ markers }) => this.markers.set(markers));
    // The bytes are handed to pdf.js, which transfers them to its worker: this reader opens them once.
    await viewer.load({ bytes: this.bytes() });
  }

  private teardown(): void {
    this.destroyed = true;
    clearTimeout(this.findTimer);
    this.strip?.destroy();
    this.strip = null;
    this.viewer?.destroy();
    this.viewer = null;
    this.disposeViewer?.();
    this.disposeViewer = null;
  }

  // ---- Toolbar -------------------------------------------------------------------------------------------------------------------------------------

  protected zoomIn(): void { this.viewer?.zoomIn(); }
  protected zoomOut(): void { this.viewer?.zoomOut(); }
  protected fitWidth(): void { this.viewer?.fitWidth(); }
  protected fitPage(): void { this.viewer?.fitPage(); }
  protected rotate(): void { this.viewer?.rotateBy(90); }

  protected goToPage(event: Event): void {
    const input = event.target as HTMLInputElement;
    const wanted = Math.trunc(Number(input.value));
    if (Number.isFinite(wanted) && wanted >= 1 && wanted <= this.pages()) this.viewer?.scrollToPage(wanted - 1);
    input.value = String(this.page() + 1);
  }

  protected togglePanel(): void {
    this.panelOpen.update((open) => !open);
  }

  protected selectTab(tab: PanelTab): void {
    this.tab.set(tab);
  }

  // ---- Find ----------------------------------------------------------------------------------------------------------------------------------------

  protected onFindInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    clearTimeout(this.findTimer);
    this.findTimer = setTimeout(() => (value.trim() === '' ? this.viewer?.findClear() : this.viewer?.find(value)), FIND_DEBOUNCE_MS);
  }

  protected onFindKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(this.findTimer);
      const value = (event.target as HTMLInputElement).value;
      if (value.trim() !== '' && this.find().query === '') this.viewer?.find(value);
      else if (event.shiftKey) this.viewer?.findPrevious();
      else this.viewer?.findNext();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      (event.target as HTMLInputElement).value = '';
      this.viewer?.findClear();
      this.viewer?.scrollElement.focus();
    }
  }

  protected findNext(): void { this.viewer?.findNext(); }
  protected findPrevious(): void { this.viewer?.findPrevious(); }

  private focusFind(): void {
    const input = this.findInput()?.nativeElement;
    input?.focus();
    input?.select();
  }

  // ---- Outline panel ---------------------------------------------------------------------------------------------------------------------------------

  protected openOutline(node: { id: string }): void {
    const found = this.findNode(this.outline(), node.id);
    if (found === null) return;
    if (found.target !== null) this.viewer?.scrollToDestination(found.target);
    else if (found.url !== null) this.pendingLink.set(found.url);
  }

  protected toggleNode(id: string, event: Event): void {
    event.stopPropagation();
    this.collapsed.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  protected jumpToMarker(marker: AnnotationMarker): void {
    this.viewer?.scrollToPage(marker.pageIndex);
  }

  protected jumpToPage(pageIndex: number): void {
    this.viewer?.scrollToPage(pageIndex);
  }

  private findNode(nodes: readonly OutlineNode[], id: string): OutlineNode | null {
    for (const node of nodes) {
      if (node.id === id) return node;
      const inner = this.findNode(node.children, id);
      if (inner !== null) return inner;
    }
    return null;
  }

  // ---- Links -----------------------------------------------------------------------------------------------------------------------------------------

  /** The reader's second, explicit click: opens the address the PDF named, in a new tab with no opener. */
  protected openLink(): void {
    const url = this.pendingLink();
    this.pendingLink.set(null);
    if (url !== null && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
  }

  protected dismissLink(): void {
    this.pendingLink.set(null);
  }
}
