import { InkRenderer } from '@dude-devtools/savesphere-ink';
import type { InkSurfaceContext, InkSurfaceFactory } from '@dude-devtools/savesphere-pdf/viewer';
import { drawInkInto } from './ink-block.js';
import { InkAuthoringController, defaultStrokeId, type InkAuthoringMode, type InkToolState } from './ink-authoring/index.js';

export interface PdfInkSurfaceDeps {
  readonly toolState: InkToolState;
  readonly newId?: () => string;
  readonly onError?: (error: unknown) => void;
  readonly onLimit?: () => void;
  /** `pointer` (the default: the web and Electron author ink from Pointer Events) or `off` (Android: the pen is the native wet layer, the controller only erases and selects). */
  readonly authoring?: InkAuthoringMode;
  /** Called once per page surface with its controller and pointer mapping; the returned function runs when the surface is destroyed. The Android page keeps the controllers to commit native strokes. */
  readonly onSurface?: (surface: PdfInkSurfaceHandle) => () => void;
}

/** What the host gets of one page's ink: its controller (to commit a stroke native finished, or to erase from forwarded samples) and the page's pointer mapping and zoom. */
export interface PdfInkSurfaceHandle {
  readonly pageIndex: number;
  readonly controller: InkAuthoringController;
  readonly context: InkSurfaceContext;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * The ink of one PDF page on the web (32-SS4, Milestone 978, PD-219, PD-221, PD-226): the page's ink container (in ink space, laid out and transformed by the annotation tools) gets the dry SVG of the
 * strokes (the shared `drawInkInto`) and the note editor's pointer-event authoring controller (`InkAuthoringController`: palm rejection, pen and highlighter, both erasers, the lasso), with the page's
 * rotation-aware pointer mapping and wet-canvas pixel ratio. Undo is the tools' single document-wide manager, so this controller's own history is not used. `auto` ink follows the container's text colour,
 * which the viewer's stylesheet fixes to black on the (always white) page.
 */
export function createPdfInkSurfaceFactory(deps: PdfInkSurfaceDeps): InkSurfaceFactory {
  return (ctx) => {
    const doc = ctx.container.ownerDocument;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'dude-ink-strokes');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    svg.style.inset = '0';
    svg.style.pointerEvents = 'none';
    ctx.container.appendChild(svg);
    const renderer = new InkRenderer();
    let queued = false;
    let destroyed = false;
    const draw = (): void => {
      queued = false;
      if (!destroyed) drawInkInto(svg, ctx.store.strokes(), renderer);
    };
    const schedule = (): void => {
      if (queued) return;
      queued = true;
      queueMicrotask(draw);
    };
    ctx.store.map.observeDeep(schedule);
    const controller = new InkAuthoringController(ctx.container, {
      toolState: deps.toolState,
      authoring: deps.authoring ?? 'pointer',
      isActive: ctx.isActive,
      isEnabled: ctx.isEnabled,
      getHeight: () => ctx.container.clientHeight,
      mapClientPoint: ctx.mapClientPoint,
      pixelRatio: ctx.pixelRatio,
      newId: deps.newId ?? defaultStrokeId,
      ...(deps.onError ? { onError: deps.onError } : {}),
      ...(deps.onLimit ? { onLimit: () => deps.onLimit?.() } : {}),
    });
    controller.setStore(ctx.store);
    draw();
    const releaseHandle = deps.onSurface?.({ pageIndex: ctx.pageIndex, controller, context: ctx });
    return {
      destroy: () => {
        destroyed = true;
        releaseHandle?.();
        ctx.store.map.unobserveDeep(schedule);
        controller.destroy();
        svg.remove();
      },
      refresh: () => controller.refresh(),
      selection: () => controller.selection(),
      selectionBounds: () => {
        const b = controller.selectionBounds();
        return b === undefined ? undefined : { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
      },
      clearSelection: () => controller.clearSelection(),
      deleteSelection: () => controller.deleteSelection(),
      moveSelection: (dx, dy) => controller.moveSelection(dx, dy),
      subscribe: (listener) => controller.subscribe(listener),
    };
  };
}
