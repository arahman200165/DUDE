import { Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { BLOCK_ID_ATTR, INK_BLOCK_NODE_NAME, INK_MAP_PREFIX, INK_PAPERS, inkMapName, type InkPaper } from '@dude-devtools/savesphere-doc';
import { InkRenderer, InkStore, measureInkMap, outlinesToPathData, type PlacedStroke } from '@dude-devtools/savesphere-ink';
import { recordSchemaVersion } from './compatibility.js';
import { insertBlockAtom } from './insert-block.js';
import {
  InkAuthoringController,
  createInkStoreOptions,
  defaultStrokeId,
  type InkAuthoringMode,
  type InkAuthoringRegistry,
  type InkLimitEvent,
  type InkScheduler,
  type InkToolState,
} from './ink-authoring/index.js';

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

/** What the host gives an ink block to make it writable (Milestone 970). Without it the block is view-only. */
export interface InkBlockAuthoringOptions {
  /**
   * `pointer`: pen, highlighter, erasers and lasso from Pointer Events (web, Electron). `off`: pen and highlighter drawing is native
   * (the Android WebView, PD-222); eraser and lasso gestures stay possible when the tool state selects them.
   */
  authoring: InkAuthoringMode;
  /** The tool state shared by all blocks; a toolbar writes it. */
  toolState: InkToolState;
  /** Whether ink is switched on (the Android palette's ink mode); default always. While it is off the blocks take no pointer and no `touch-action`. */
  isActive?: () => boolean;
  /** Tracks the active block so one toolbar can undo, redo and act on the lasso selection of the block last drawn in. */
  registry?: InkAuthoringRegistry;
  /**
   * A stroke or paste hit a limit (4,000 strokes in the block, or 3 MiB of ink in the note): show "limit reached - continue in a new ink block".
   * `continueInNewBlock()` inserts an empty ink block after this one (it returns false when the editor cannot).
   */
  onLimit?: (event: InkLimitEvent & { blockId: string; continueInNewBlock: () => boolean }) => void;
  onError?: (error: unknown) => void;
  /** Stroke ID source (default `crypto.randomUUID`) and frame/timer seam, for tests. */
  newId?: () => string;
  scheduler?: InkScheduler;
}

export interface InkBlockOptions {
  /** The document whose `ink:<blockId>` maps hold the strokes, and where the schema version is recorded. Absent: the block renders empty. */
  document?: Y.Doc;
  /** Make the block writable. Absent: view-only (read-only previews, the exports' consumers). Needs `document`. */
  inkAuthoring?: InkBlockAuthoringOptions;
}

/** Encoded ink bytes of the note's other ink containers, so the 3 MiB per-note limit is checked across all of them. */
export function otherInkBytesOf(doc: Y.Doc, blockId: string): number {
  let bytes = 0;
  const own = inkMapName(blockId);
  for (const name of doc.share.keys()) {
    if (!name.startsWith(INK_MAP_PREFIX) || name === own) continue;
    bytes += measureInkMap(doc.getMap<Y.Map<unknown>>(name)).bytes;
  }
  return bytes;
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
      /** Insert an empty ink block (same paper and height) right after the ink block with this block ID, or the selected one: "Continue in a new ink block". */
      insertInkBlockAfter: (blockId?: string) => ReturnType;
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
    // The ink tools find a stroke's dry copy by this (hiding it while the lasso drags it).
    el.setAttribute('data-stroke-id', path.id);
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
    return { document: undefined, inkAuthoring: undefined };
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
      insertInkBlockAfter:
        blockId =>
        ({ state, tr, dispatch }) => {
          const target = findInkBlock(state.doc, state.selection.from, blockId);
          if (!target) return false;
          if (dispatch) {
            const { paper, height } = target.node.attrs;
            tr.insert(target.pos + target.node.nodeSize, this.type.create({ paper: inkPaperOf(paper), height: clampInkHeight(height) }));
            dispatch(tr);
          }
          return true;
        },
    };
  },

  addNodeView() {
    const doc = this.options.document;
    const authoring = doc ? this.options.inkAuthoring : undefined;
    return ({ node, editor }) => {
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
      let currentBlockId: string | null = null;
      const controller = authoring
        ? new InkAuthoringController(dom, {
            toolState: authoring.toolState,
            authoring: authoring.authoring,
            ...(authoring.registry ? { registry: authoring.registry } : {}),
            ...(authoring.scheduler ? { scheduler: authoring.scheduler } : {}),
            ...(authoring.newId ? { newId: authoring.newId } : {}),
            isEnabled: () => editor.isEditable,
            ...(authoring.isActive ? { isActive: authoring.isActive } : {}),
            getHeight: () => dom.clientHeight,
            maxHeight: INK_BLOCK_MAX_HEIGHT,
            onGrow: height => {
              if (currentBlockId) editor.commands.setInkBlockHeight(height, currentBlockId);
            },
            onLimit: event => {
              const blockId = currentBlockId;
              if (blockId) authoring.onLimit?.({ ...event, blockId, continueInNewBlock: () => editor.commands.insertInkBlockAfter(blockId) });
            },
            ...(authoring.onError ? { onError: authoring.onError } : {}),
          })
        : null;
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
        currentBlockId = blockId;
        if (blockId && doc) {
          // An authoring block writes through a store with the local origin (undo tracking) and an ID source (long strokes are split, not refused).
          store = new InkStore(doc, {
            container: inkMapName(blockId),
            ...(authoring ? createInkStoreOptions(authoring.newId ?? defaultStrokeId, () => otherInkBytesOf(doc, blockId)) : {}),
          });
          map = store.map;
          map.observeDeep(schedule);
        }
        controller?.setStore(store);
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
        // While the pointer is inking, ProseMirror must not also select the atom or start a drag.
        stopEvent: event => controller?.owns(event) ?? false,
        update: updated => {
          if (updated.type !== node.type) return false;
          apply(updated);
          controller?.refresh();
          return true;
        },
        destroy: () => {
          destroyed = true;
          controller?.destroy();
          map?.unobserveDeep(schedule);
          map = null;
          store = null;
        },
      };
    };
  },
});
