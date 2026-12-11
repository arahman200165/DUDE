import { Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { BLOCK_ID_ATTR, INK_BLOCK_NODE_NAME, INK_PAPERS, inkMapName, type InkPaper } from '@dude-devtools/savesphere-doc';
import { InkRenderer, InkStore, outlinesToPathData, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { recordSchemaVersion } from './compatibility.js';
import { insertBlockAtom } from './insert-block.js';

export const INK_BLOCK_DEFAULT_HEIGHT = 240;
export const INK_BLOCK_MIN_HEIGHT = 64;
export const INK_BLOCK_MAX_HEIGHT = 4000;

export const clampInkHeight = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(INK_BLOCK_MAX_HEIGHT, Math.max(INK_BLOCK_MIN_HEIGHT, Math.round(n))) : INK_BLOCK_DEFAULT_HEIGHT;
};
export const inkPaperOf = (value: unknown): InkPaper => (typeof value === 'string' && (INK_PAPERS as readonly string[]).includes(value) ? (value as InkPaper) : 'none');

export interface InkBlockAttrs {
  height?: number;
  paper?: InkPaper;
}

export interface InkBlockOptions {
  /** The document whose `ink:<blockId>` maps hold the strokes, and where the schema version is recorded. Absent: the block renders empty. */
  document?: Y.Doc;
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    inkBlock: {
      /** Insert an empty ink block at the selection (strokes are authored by the ink tools, not here). Records the schema version in the document. */
      insertInkBlock: (attrs?: InkBlockAttrs) => ReturnType;
      /** Set the paper of the ink block with this block ID, or of the selected one. */
      setInkBlockPaper: (paper: InkPaper, blockId?: string) => ReturnType;
      /** Set the height of the ink block with this block ID, or of the selected one (clamped to 64..4000). */
      setInkBlockHeight: (height: number, blockId?: string) => ReturnType;
    };
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Position of the ink block with this block ID, or of the selected one. */
function findInkBlock(doc: PMNode, selectionFrom: number, blockId?: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name !== INK_BLOCK_NODE_NAME) return true;
    if (blockId !== undefined ? node.attrs[BLOCK_ID_ATTR] === blockId : pos === selectionFrom) found = { pos, node };
    return false;
  });
  return found;
}

/** Draw the strokes into an `<svg>`: container space is CSS pixels, an `auto` stroke follows the text colour (`currentColor`), so it works in every theme. */
export function drawInkInto(svg: SVGSVGElement, strokes: readonly PlacedStroke[], renderer: InkRenderer): void {
  const auto = new Set(strokes.filter(s => s.color === 'auto').map(s => s.id));
  const fragment = svg.ownerDocument.createDocumentFragment();
  for (const path of renderer.paths(strokes)) {
    const d = outlinesToPathData(path.outlines);
    if (!d) continue;
    const el = svg.ownerDocument.createElementNS(SVG_NS, 'path');
    el.setAttribute('d', d);
    el.setAttribute('fill', auto.has(path.id) ? 'currentColor' : path.color);
    if (path.opacity < 1) el.setAttribute('fill-opacity', String(Math.round(path.opacity * 100) / 100));
    if (path.transform) el.setAttribute('transform', `matrix(${path.transform.join(' ')})`);
    fragment.appendChild(el);
  }
  svg.replaceChildren(fragment);
}

/**
 * The `inkBlock` node (PD-223): a block atom with a block ID, a height and a paper. Its strokes are not in the node: they live in the `Y.Map` `ink:<blockId>` of the same
 * document, so a text edit never touches them. This view only draws them (the dry renderer of `@dude-devtools/savesphere-ink`); the paper is display-only CSS
 * (`[data-paper]`, host stylesheets resolve it from theme tokens) and is never exported as ink.
 */
export const InkBlock = Node.create<InkBlockOptions>({
  name: INK_BLOCK_NODE_NAME,
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { document: undefined };
  },

  addAttributes() {
    return {
      height: {
        default: INK_BLOCK_DEFAULT_HEIGHT,
        parseHTML: element => clampInkHeight(element.getAttribute('data-height')),
        renderHTML: attributes => ({ 'data-height': String(clampInkHeight(attributes.height)) }),
      },
      paper: {
        default: 'none',
        parseHTML: element => inkPaperOf(element.getAttribute('data-paper')),
        renderHTML: attributes => ({ 'data-paper': inkPaperOf(attributes.paper) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-ink-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { ...HTMLAttributes, 'data-ink-block': '' }];
  },

  addCommands() {
    return {
      insertInkBlock:
        attrs =>
        ({ commands }) => {
          const inserted = insertBlockAtom(commands, { type: this.name, attrs: { height: clampInkHeight(attrs?.height), paper: inkPaperOf(attrs?.paper) } });
          if (inserted && this.options.document) recordSchemaVersion(this.options.document);
          return inserted;
        },
      setInkBlockPaper:
        (paper, blockId) =>
        ({ state, tr, dispatch }) => {
          if (!(INK_PAPERS as readonly string[]).includes(paper)) return false;
          const target = findInkBlock(state.doc, state.selection.from, blockId);
          if (!target) return false;
          if (dispatch) dispatch(tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, paper }));
          return true;
        },
      setInkBlockHeight:
        (height, blockId) =>
        ({ state, tr, dispatch }) => {
          if (!Number.isFinite(height)) return false;
          const target = findInkBlock(state.doc, state.selection.from, blockId);
          if (!target) return false;
          if (dispatch) dispatch(tr.setNodeMarkup(target.pos, undefined, { ...target.node.attrs, height: clampInkHeight(height) }));
          return true;
        },
    };
  },

  addNodeView() {
    const doc = this.options.document;
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.setAttribute('data-ink-block', '');
      dom.contentEditable = 'false';
      dom.setAttribute('role', 'img');
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'dude-ink-strokes');
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', '100%');
      svg.setAttribute('aria-hidden', 'true');
      dom.appendChild(svg);

      const renderer = new InkRenderer();
      let store: InkStore | null = null;
      let map: Y.Map<Y.Map<unknown>> | null = null;
      let queued = false;
      let destroyed = false;
      const draw = (): void => {
        queued = false;
        if (destroyed || !store) return svg.replaceChildren();
        const strokes = store.strokes();
        drawInkInto(svg, strokes, renderer);
        dom.setAttribute('aria-label', strokes.length === 0 ? 'Empty handwriting block' : `Handwriting, ${strokes.length} ${strokes.length === 1 ? 'stroke' : 'strokes'}`);
      };
      // A microtask, not a timer: it runs before the next frame, so a stroke the host just committed is painted in time for its acknowledgement.
      const schedule = (): void => {
        if (queued) return;
        queued = true;
        queueMicrotask(draw);
      };
      const bind = (blockId: string | null): void => {
        map?.unobserveDeep(schedule);
        map = null;
        store = null;
        if (blockId && doc) {
          store = new InkStore(doc, { container: inkMapName(blockId) });
          map = store.map;
          map.observeDeep(schedule);
        }
        draw();
      };
      const apply = (current: PMNode): void => {
        dom.style.setProperty('--ink-height', `${clampInkHeight(current.attrs.height)}px`);
        dom.setAttribute('data-paper', inkPaperOf(current.attrs.paper));
        const blockId = (current.attrs[BLOCK_ID_ATTR] as string | null) ?? null;
        if (blockId) dom.setAttribute('data-block-id', blockId);
        else dom.removeAttribute('data-block-id');
        bindIfChanged(blockId);
      };
      let boundId: string | null | undefined;
      const bindIfChanged = (blockId: string | null): void => {
        if (blockId === boundId) return;
        boundId = blockId;
        bind(blockId);
      };
      apply(node);
      return {
        dom,
        // The block is an atom: nothing inside it is editable, and the strokes mutate the SVG without ProseMirror noticing.
        ignoreMutation: () => true,
        stopEvent: () => false,
        update: updated => {
          if (updated.type !== node.type) return false;
          apply(updated);
          return true;
        },
        destroy: () => {
          destroyed = true;
          map?.unobserveDeep(schedule);
          map = null;
          store = null;
        },
      };
    };
  },
});
