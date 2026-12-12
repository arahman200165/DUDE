/**
 * The viewer's structural stylesheet (32-SS4, Milestone 977, PD-225): page placement, the text layer rules the Android spike proved necessary (the page element defines the scale variables and the
 * text-layer font size is `calc(var(--text-scale-factor) * var(--font-height))`, or every span is the wrong size), the link and overlay layers, and the find highlight. It carries no theme: the
 * host sets the `--pdfv-*` variables from its own tokens (`--pdfv-match`, `--pdfv-match-current`, `--pdfv-focus`), and the fallbacks are CSS system colors. The page "paper" stays white (a PDF
 * is a document with its own colors, PD-225), whatever the app theme.
 */
export const PDF_VIEWER_CSS = `
.pdfv { position: relative; width: 100%; height: 100%; min-height: 0; overflow: hidden; }
.pdfv-scroller { position: absolute; inset: 0; overflow: auto; overscroll-behavior: contain; outline: none; }
.pdfv-scroller:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); outline-offset: -2px; }
.pdfv-pages { position: relative; }
.pdfv-page { position: absolute; overflow: hidden; background: white; --scale-round-x: 1px; --scale-round-y: 1px; contain: layout paint; }
.pdfv-content { position: absolute; inset: 0; }
.pdfv-content[data-pending] { visibility: hidden; }
.pdfv-canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
.pdfv-links { position: absolute; inset: 0; pointer-events: none; }
.pdfv-link { position: absolute; display: block; pointer-events: auto; cursor: pointer; }
.pdfv-link:hover { background: color-mix(in srgb, var(--pdfv-match, Mark) 25%, transparent); }
.pdfv-link:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); }
.pdfv-overlay { position: absolute; inset: 0; pointer-events: none; }
.pdfv .textLayer { color-scheme: only light; position: absolute; text-align: initial; inset: 0; overflow: clip; opacity: 1; line-height: 1; letter-spacing: normal; word-spacing: normal; -webkit-text-size-adjust: none; text-size-adjust: none; forced-color-adjust: none; transform-origin: 0 0; caret-color: CanvasText; z-index: 0; --min-font-size: 1; --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size)); --min-font-size-inv: calc(1 / var(--min-font-size)); }
.pdfv .textLayer :is(span, br) { color: transparent; position: absolute; white-space: pre; cursor: text; transform-origin: 0% 0%; -webkit-user-select: text; user-select: text; }
.pdfv .textLayer > :not(.markedContent), .pdfv .textLayer .markedContent span:not(.markedContent) { z-index: 1; --font-height: 0; font-size: calc(var(--text-scale-factor) * var(--font-height)); --scale-x: 1; --rotate: 0deg; transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv)); }
.pdfv .textLayer .markedContent { display: contents; }
.pdfv .textLayer ::selection { background: color-mix(in srgb, var(--pdfv-focus, Highlight) 35%, transparent); color: transparent; }
.pdfv .textLayer .endOfContent { display: block; position: absolute; inset: 100% 0 0; z-index: 0; cursor: default; -webkit-user-select: none; user-select: none; }
.pdfv .textLayer.selecting .endOfContent { top: 0; }
.pdfv .textLayer .pdfv-match { background: color-mix(in srgb, var(--pdfv-match, Mark) 55%, transparent); border-radius: 2px; }
.pdfv .textLayer .pdfv-match-current { background: color-mix(in srgb, var(--pdfv-match-current, Highlight) 60%, transparent); outline: 1px solid var(--pdfv-match-current, Highlight); }
.pdfa { position: absolute; inset: 0; pointer-events: none; color-scheme: only light; }
.pdfa-markup { position: absolute; left: 0; top: 0; pointer-events: none; overflow: visible; }
.pdfa-highlight { opacity: 0.4; mix-blend-mode: multiply; }
.pdfa-highlight[data-selected], .pdfa-line[data-selected] { filter: drop-shadow(0 0 2px var(--pdfv-focus, Highlight)); }
.pdfa-line { stroke-linecap: butt; }
.pdfa-ink { position: absolute; left: 0; top: 0; transform-origin: 0 0; pointer-events: none; color: CanvasText; }
.pdfa[data-ink="on"][data-writable="true"] .pdfa-ink { pointer-events: auto; }
.pdfa-boxes, .pdfa-notes { position: absolute; inset: 0; pointer-events: none; }
.pdfa-box { position: absolute; pointer-events: auto; box-sizing: border-box; transform-origin: 50% 50%; border: 1px dashed transparent; }
.pdfa-box:hover, .pdfa-box[data-selected], .pdfa-box:focus-within { border-color: var(--pdfv-focus, Highlight); }
.pdfa[data-ink="on"] .pdfa-box, .pdfa[data-ink="on"] .pdfa-note { pointer-events: none; }
.pdfa-box-text { position: absolute; inset: 0; width: 100%; height: 100%; box-sizing: border-box; margin: 0; padding: 1px 2px; resize: none; overflow: hidden; border: 0; outline: none; background: transparent; font-family: Helvetica, Arial, sans-serif; line-height: 1.2; white-space: pre-wrap; overflow-wrap: anywhere; cursor: text; }
.pdfa-box-text:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); outline-offset: 1px; }
.pdfa-grip, .pdfa-handle { display: none; position: absolute; box-sizing: border-box; background: Canvas; border: 1.5px solid var(--pdfv-focus, Highlight); }
.pdfa-box[data-selected] .pdfa-grip, .pdfa-box[data-selected] .pdfa-handle, .pdfa-box:hover .pdfa-grip { display: block; }
.pdfa-grip { left: 0; top: -16px; width: 16px; height: 14px; cursor: move; touch-action: none; }
.pdfa-handle { width: 10px; height: 10px; touch-action: none; }
.pdfa-handle[data-part="nw"] { left: -6px; top: -6px; cursor: nwse-resize; }
.pdfa-handle[data-part="ne"] { right: -6px; top: -6px; cursor: nesw-resize; }
.pdfa-handle[data-part="se"] { right: -6px; bottom: -6px; cursor: nwse-resize; }
.pdfa-handle[data-part="sw"] { left: -6px; bottom: -6px; cursor: nesw-resize; }
.pdfa-note { position: absolute; width: 18px; height: 18px; padding: 0; margin: 0; pointer-events: auto; cursor: pointer; background: var(--pdfa-color, CanvasText); border: 1.5px solid CanvasText; border-radius: 2px 2px 2px 0; }
.pdfa-note:focus-visible, .pdfa-note[data-selected] { outline: 2px solid var(--pdfv-focus, Highlight); outline-offset: 1px; }
.pdfa-surface { position: absolute; inset: 0; pointer-events: none; }
.pdfa[data-tool="note"][data-writable="true"] .pdfa-surface, .pdfa[data-tool="textbox"][data-writable="true"] .pdfa-surface { pointer-events: auto; cursor: crosshair; touch-action: none; }
.pdfa-preview { position: absolute; border: 1px dashed var(--pdfv-focus, Highlight); pointer-events: none; }
.pdfa-pop { position: absolute; width: 240px; padding: 4px; box-sizing: border-box; pointer-events: auto; background: Canvas; color: CanvasText; border: 1px solid CanvasText; border-radius: 3px; box-shadow: 0 2px 8px color-mix(in srgb, CanvasText 30%, transparent); z-index: 2; }
.pdfa-pop-text { display: block; width: 100%; min-height: 72px; box-sizing: border-box; resize: vertical; margin: 0; padding: 4px; background: Canvas; color: CanvasText; border: 1px solid color-mix(in srgb, CanvasText 40%, transparent); font: inherit; font-size: 13px; }
.pdfa-pop-text:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); }
.pdfv-thumbs { position: relative; width: 100%; height: 100%; overflow: auto; outline: none; }
.pdfv-thumbs:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); outline-offset: -2px; }
.pdfv-thumbs-inner { position: relative; width: 100%; }
.pdfv-thumb { position: absolute; left: 0; right: 0; display: flex; flex-direction: column; align-items: center; gap: 2px; margin: 0 auto; padding: 4px; background: transparent; border: 1px solid transparent; border-radius: 3px; color: inherit; font: inherit; cursor: pointer; }
.pdfv-thumb[aria-current="page"] { border-color: var(--pdfv-focus, Highlight); }
.pdfv-thumb:focus-visible { outline: 2px solid var(--pdfv-focus, Highlight); outline-offset: 1px; }
.pdfv-thumb-frame { position: relative; background: white; box-shadow: 0 0 0 1px color-mix(in srgb, CanvasText 30%, transparent); }
.pdfv-thumb-frame canvas { display: block; width: 100%; height: 100%; }
.pdfv-thumb-label { font-size: 0.75em; }
`;

const adopted = new WeakSet<object>();

/** Installs the stylesheet once into a document (or a shadow root). Uses a constructable stylesheet where there is one (it is not an inline `<style>`, so a strict `style-src` leaves it alone) and a `<style>` element otherwise. */
export function adoptViewerStyles(root: Document | ShadowRoot): void {
  if (adopted.has(root)) return;
  adopted.add(root);
  const win = (root instanceof Document ? root.defaultView : root.ownerDocument.defaultView) as (Window & typeof globalThis) | null;
  const Sheet = win?.CSSStyleSheet;
  if (Sheet !== undefined && 'replaceSync' in Sheet.prototype && 'adoptedStyleSheets' in root) {
    try {
      const sheet = new Sheet();
      sheet.replaceSync(PDF_VIEWER_CSS);
      (root as Document).adoptedStyleSheets = [...(root as Document).adoptedStyleSheets, sheet];
      return;
    } catch {
      // fall through to the element
    }
  }
  const doc = root instanceof Document ? root : root.ownerDocument;
  const style = doc.createElement('style');
  style.setAttribute('data-pdf-viewer', '');
  style.textContent = PDF_VIEWER_CSS;
  (root instanceof Document ? root.head : root).appendChild(style);
}
