import type { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { inkMapName } from '@dude-devtools/savesphere-doc';
import { InkRenderer, InkStore } from '@dude-devtools/savesphere-ink';
import { drawInkInto, otherInkBytesOf, type InkBlockAuthoringOptions } from './ink-block.js';
import { InkAuthoringController, createInkStoreOptions, defaultStrokeId } from './ink-authoring/index.js';

/**
 * The ink overlay of an `image` node (PD-223): the strokes live in `ink:<blockId>` of the same document, in the PICTURE'S OWN PIXEL SPACE (one unit is one pixel of the picture at its natural
 * size), anchored at its top-left corner, so a stroke stays on the same spot of the picture however wide the node is shown and on every client. The overlay element is therefore laid
 * out at the picture's natural size and scaled down (or up) with a CSS transform to the rendered width; the ink controller already maps pointer positions through a CSS scale
 * (`ContainerFrame`), so the same controller that writes an ink block writes here, with the same limits (4,000 strokes in the container, 3 MiB of ink in the note).
 */
export interface OverlayLayout {
  /** The overlay's CSS size: the picture's natural size. */
  readonly width: number;
  readonly height: number;
  /** Rendered width over natural width. */
  readonly scale: number;
}

/** The overlay's size and scale for a picture of natural size `naturalWidth x naturalHeight` shown `renderedWidth` px wide; null until the picture has a size. */
export function imageOverlayLayout(naturalWidth: number, naturalHeight: number, renderedWidth: number): OverlayLayout | null {
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) return null;
  const scale = renderedWidth > 0 && Number.isFinite(renderedWidth) ? renderedWidth / naturalWidth : 1;
  return { width: naturalWidth, height: naturalHeight, scale };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ImageInkOverlay {
  readonly dom: HTMLElement;
  /** Bind to (or release) the strokes of this block. */
  setBlockId(blockId: string | null): void;
  /** Lay out for the picture now showing (call after it loads and whenever its rendered width changes); `null` hides the overlay. */
  layout(image: HTMLImageElement | null): void;
  refresh(): void;
  owns(event: Event): boolean;
  destroy(): void;
}

/** Builds the overlay element, its dry SVG and (when `authoring` is pointer-driven) the writing controller. */
export function createImageInkOverlay(doc: Y.Doc, editor: Editor, authoring: InkBlockAuthoringOptions | undefined): ImageInkOverlay {
  const dom = document.createElement('div');
  dom.setAttribute('data-image-ink', '');
  dom.contentEditable = 'false';
  dom.hidden = true;
  dom.style.transformOrigin = 'top left';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'dude-ink-strokes');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('aria-hidden', 'true');
  dom.appendChild(svg);

  const renderer = new InkRenderer();
  // A controller in every authoring mode, as for an ink block: `pointer` draws here, `off` (Android) leaves the pen to the native wet layer but keeps eraser, lasso and the commit of native strokes.
  const pointer = authoring;
  let currentBlockId: string | null = null;
  const controller = pointer
    ? new InkAuthoringController(dom, {
        toolState: pointer.toolState,
        authoring: pointer.authoring,
        ...(pointer.registry ? { registry: pointer.registry } : {}),
        ...(pointer.scheduler ? { scheduler: pointer.scheduler } : {}),
        ...(pointer.newId ? { newId: pointer.newId } : {}),
        isEnabled: () => editor.isEditable,
        ...(pointer.isActive ? { isActive: pointer.isActive } : {}),
        getHeight: () => dom.clientHeight,
        onLimit: event => {
          const blockId = currentBlockId;
          if (blockId) pointer.onLimit?.({ ...event, blockId, continueInNewBlock: () => insertInkBlockAfterImage(editor, blockId) });
        },
        ...(pointer.onError ? { onError: pointer.onError } : {}),
      })
    : null;

  let store: InkStore | null = null;
  let map: Y.Map<Y.Map<unknown>> | null = null;
  let queued = false;
  let destroyed = false;
  const draw = (): void => {
    queued = false;
    if (destroyed || !store) return svg.replaceChildren();
    drawInkInto(svg, store.strokes(), renderer);
  };
  const schedule = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(draw);
  };
  const bind = (blockId: string | null): void => {
    map?.unobserveDeep(schedule);
    map = null;
    store = null;
    currentBlockId = blockId;
    if (blockId) {
      store = new InkStore(doc, {
        container: inkMapName(blockId),
        ...(pointer ? createInkStoreOptions(pointer.newId ?? defaultStrokeId, () => otherInkBytesOf(doc, blockId)) : {}),
      });
      map = store.map;
      map.observeDeep(schedule);
    }
    controller?.setStore(store);
    draw();
  };

  let boundId: string | null | undefined;
  return {
    dom,
    setBlockId: blockId => {
      if (blockId === boundId) return;
      boundId = blockId;
      if (blockId) dom.setAttribute('data-block-id', blockId);
      else dom.removeAttribute('data-block-id');
      bind(blockId);
    },
    layout: image => {
      const layout = image === null ? null : imageOverlayLayout(image.naturalWidth, image.naturalHeight, image.clientWidth);
      if (layout === null) {
        dom.hidden = true;
        return;
      }
      dom.hidden = false;
      dom.style.width = `${layout.width}px`;
      dom.style.height = `${layout.height}px`;
      dom.style.transform = layout.scale === 1 ? '' : `scale(${layout.scale})`;
      controller?.refresh();
    },
    refresh: () => controller?.refresh(),
    owns: event => controller?.owns(event) ?? false,
    destroy: () => {
      destroyed = true;
      controller?.destroy();
      map?.unobserveDeep(schedule);
      map = null;
      store = null;
    },
  };
}

/** Insert an empty ink block right after the image with this block ID: "Continue in a new ink block" when an overlay's stroke limit is reached. */
export function insertInkBlockAfterImage(editor: Editor, blockId: string): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  return editor
    .chain()
    .command(({ state, tr, dispatch }) => {
      let target: { pos: number; size: number } | null = null;
      state.doc.descendants((node, pos) => {
        if (target !== null) return false;
        if (node.type.name === 'image' && node.attrs['blockId'] === blockId) target = { pos, size: node.nodeSize };
        return false;
      });
      const found = target as { pos: number; size: number } | null;
      const ink = state.schema.nodes['inkBlock'];
      if (found === null || ink === undefined) return false;
      if (dispatch) dispatch(tr.insert(found.pos + found.size, ink.create()));
      return true;
    })
    .run();
}
