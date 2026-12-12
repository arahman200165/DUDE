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
