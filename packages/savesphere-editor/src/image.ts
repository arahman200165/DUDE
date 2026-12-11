import { Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type * as Y from 'yjs';
import { IMAGE_NODE_NAME, BLOCK_ID_ATTR } from '@dude-devtools/savesphere-doc';
import { recordSchemaVersion } from './compatibility.js';
import { insertBlockAtom } from './insert-block.js';
import { createImageInkOverlay } from './image-ink.js';
import type { InkBlockAuthoringOptions } from './ink-block.js';

export const IMAGE_MIN_WIDTH = 16;
export const IMAGE_MAX_WIDTH = 4096;
const SHA256 = /^[0-9a-f]{64}$/;

export const isSha256 = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);
export const clampImageWidth = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(IMAGE_MAX_WIDTH, Math.max(IMAGE_MIN_WIDTH, Math.round(n))) : null;
};

/**
 * What the editor will put in an `<img src>`: a `blob:` URL or a raster or SVG `data:image/` URL the host built from the attachment bytes. The WebView page keeps
 * `connect-src 'none'` and `img-src data: blob:`, and no host gets the editor to load a network address by returning one.
 */
export const safeImageSrc = (value: unknown): string | null =>
  typeof value === 'string' && (value.startsWith('blob:') || /^data:image\/[a-z0-9.+-]+[;,]/i.test(value)) ? value : null;

export interface ImageNodeOptions {
  /**
   * Turns an attachment's SHA-256 into a URL for the bytes: synchronously, as a promise, or `undefined` when the bytes are not available (the node then shows its alt text).
   * The host decides where bytes come from (a blob URL the web client fetched, a data URL the Android bridge delivered); the editor never loads anything itself.
   */
  resolveImageSrc?: (sha256: string) => string | Promise<string> | undefined;
  /** Where the schema version is recorded when an image is first inserted, and whose `ink:<blockId>` maps hold the strokes drawn over an image. */
  document?: Y.Doc;
  /** Make the ink overlay of an image writable (Milestone 972): the same options as an ink block's. Only `authoring: 'pointer'` writes; without it the overlay is view-only. Needs `document`. */
  inkAuthoring?: InkBlockAuthoringOptions;
}

export interface ImageInput {
  sha256: string;
  alt?: string;
  width?: number | null;
  /** Insert at this document position instead of the selection (a drop point, or the caret when an upload started). Still one transaction. */
  at?: number;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    image: {
      /** Insert an image block that references an attachment by SHA-256 (the attachment itself is the host's concern). Records the schema version in the document. */
      insertImage: (input: ImageInput) => ReturnType;
    };
  }
}

/** The `image` node (PD-223): a block atom naming an attachment by SHA-256, with alt text and an optional display width. */
export const ImageNode = Node.create<ImageNodeOptions>({
  name: IMAGE_NODE_NAME,
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { resolveImageSrc: undefined, document: undefined, inkAuthoring: undefined };
  },

  addAttributes() {
    return {
      sha256: {
        default: null,
        parseHTML: element => (isSha256(element.getAttribute('data-sha256')) ? element.getAttribute('data-sha256') : null),
        renderHTML: attributes => (isSha256(attributes.sha256) ? { 'data-sha256': attributes.sha256 as string } : {}),
      },
      alt: {
        default: '',
        parseHTML: element => (element.getAttribute('alt') ?? '').slice(0, 1000),
        renderHTML: attributes => (typeof attributes.alt === 'string' && attributes.alt ? { alt: attributes.alt } : {}),
      },
      width: {
        default: null,
        parseHTML: element => clampImageWidth(element.getAttribute('data-width')),
        renderHTML: attributes => {
          const width = clampImageWidth(attributes.width);
          return width === null ? {} : { 'data-width': String(width) };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'img[data-sha256]' }];
  },

  renderHTML({ HTMLAttributes }) {
    // No `src`: the bytes are an attachment, and a copied image carries only the reference.
    return ['img', HTMLAttributes];
  },

  addCommands() {
    return {
      insertImage:
        input =>
        ({ commands }) => {
          if (!isSha256(input?.sha256)) return false;
          const at = input.at;
          if (typeof at === 'number' && Number.isInteger(at) && at >= 0) {
            commands.command(({ tr }) => {
              tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(at, tr.doc.content.size))));
              return true;
            });
          }
          const inserted = insertBlockAtom(commands, {
            type: this.name,
            attrs: { sha256: input.sha256, alt: (input.alt ?? '').slice(0, 1000), width: clampImageWidth(input.width) },
          });
          if (inserted && this.options.document) recordSchemaVersion(this.options.document);
          return inserted;
        },
    };
  },

  addNodeView() {
    const resolve = this.options.resolveImageSrc;
    const doc = this.options.document;
    const authoring = this.options.inkAuthoring;
    return ({ node, editor }) => {
      const dom = document.createElement('figure');
      dom.setAttribute('data-image', '');
      dom.contentEditable = 'false';
      // The picture (or its placeholder) is replaced as a unit; the ink overlay beside it is not.
      const media = document.createElement('div');
      media.setAttribute('data-image-media', '');
      dom.appendChild(media);
      const overlay = doc ? createImageInkOverlay(doc, editor, authoring) : null;
      if (overlay) dom.appendChild(overlay.dom);
      let token = 0;
      let shownSha: string | null | undefined;
      let shownImg: HTMLImageElement | null = null;
      let observer: ResizeObserver | null = null;
      const lay = (): void => overlay?.layout(shownImg);
      const watch = (img: HTMLImageElement | null): void => {
        observer?.disconnect();
        shownImg = img;
        if (img === null) return overlay?.layout(null);
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(lay);
          observer.observe(img);
        }
        if (img.complete && img.naturalWidth > 0) lay();
        else img.addEventListener('load', lay, { once: true });
      };
      const placeholder = (alt: string): void => {
        const span = document.createElement('span');
        span.setAttribute('data-image-placeholder', '');
        span.setAttribute('role', 'img');
        span.setAttribute('aria-label', alt || 'Image');
        span.textContent = alt || 'Image';
        media.replaceChildren(span);
        watch(null);
      };
      const show = (current: PMNode): void => {
        const sha = isSha256(current.attrs.sha256) ? (current.attrs.sha256 as string) : null;
        const alt = typeof current.attrs.alt === 'string' ? current.attrs.alt : '';
        const width = clampImageWidth(current.attrs.width);
        dom.style.setProperty('--image-width', width === null ? 'auto' : `${width}px`);
        const blockId = current.attrs[BLOCK_ID_ATTR] as string | null;
        if (blockId) dom.setAttribute('data-block-id', blockId);
        else dom.removeAttribute('data-block-id');
        overlay?.setBlockId(blockId);
        if (sha === shownSha) {
          // The same attachment: only the alt text may have changed, so nothing is resolved again. A new width changes the rendered size, which the observer reports.
          const img = media.querySelector('img');
          if (img) img.alt = alt;
          else placeholder(alt);
          lay();
          return;
        }
        shownSha = sha;
        const mine = ++token;
        placeholder(alt);
        if (!sha || !resolve) return;
        const place = (url: string | undefined): void => {
          const src = safeImageSrc(url);
          if (mine !== token || src === null) return;
          const img = document.createElement('img');
          img.alt = alt;
          img.decoding = 'async';
          img.draggable = false;
          img.addEventListener('error', () => {
            if (mine === token) placeholder(alt);
          });
          img.src = src;
          media.replaceChildren(img);
          watch(img);
        };
        let result: string | Promise<string> | undefined;
        try {
          result = resolve(sha);
        } catch {
          return;
        }
        if (result instanceof Promise) result.then(place, () => undefined);
        else place(result);
      };
      show(node);

      // The overlay takes the pointer only while the image is selected or a pen is over it, so a click or a drag of the image behaves as it always did.
      let selected = false;
      let penOver = false;
      const arm = (): void => {
        if (selected || penOver) dom.setAttribute('data-ink-armed', '');
        else dom.removeAttribute('data-ink-armed');
      };
      const onPointerOver = (event: PointerEvent): void => {
        if (event.pointerType !== 'pen') return;
        penOver = true;
        arm();
      };
      const onPointerLeave = (): void => {
        penOver = false;
        arm();
      };
      if (overlay && authoring !== undefined) {
        dom.addEventListener('pointerover', onPointerOver);
        dom.addEventListener('pointerleave', onPointerLeave);
      }
      return {
        dom,
        ignoreMutation: () => true,
        // While the pointer is inking, ProseMirror must not also select the node or start a drag.
        stopEvent: event => overlay?.owns(event) ?? false,
        selectNode: () => {
          selected = true;
          dom.classList.add('ProseMirror-selectednode');
          arm();
        },
        deselectNode: () => {
          selected = false;
          dom.classList.remove('ProseMirror-selectednode');
          arm();
        },
        update: updated => {
          if (updated.type !== node.type) return false;
          show(updated);
          overlay?.refresh();
          return true;
        },
        destroy: () => {
          token++;
          observer?.disconnect();
          dom.removeEventListener('pointerover', onPointerOver);
          dom.removeEventListener('pointerleave', onPointerLeave);
          overlay?.destroy();
        },
      };
    };
  },
});
