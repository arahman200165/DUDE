/** Where `angular.json` copies the KaTeX stylesheet (`assets/vendor/katex/`, with only the woff2 fonts beside it) and where `ngsw-config*.json` lists it as a lazy group. */
export const KATEX_STYLESHEET_PATH = 'assets/vendor/katex/katex.min.css';
const LINK_ID = 'dude-katex-stylesheet';

/**
 * Adds the KaTeX stylesheet once, on demand (PD-163, Milestone 861): it is deliberately not a root `*.css` (that would join the prefetched app group and its
 * 800 kB cap) and not an Angular component style (its 25 kB trips the `anyComponentStyle` budget). The link resolves against the document base, so it works
 * under both the Pages base (`/DUDE/`) and the Hub's `/`. The fonts are fetched by the browser only when a math block is actually drawn.
 */
export function ensureKatexStylesheet(doc: Document): HTMLLinkElement {
  const existing = doc.getElementById(LINK_ID);
  if (existing instanceof HTMLLinkElement) return existing;
  const link = doc.createElement('link');
  link.id = LINK_ID;
  link.rel = 'stylesheet';
  link.href = new URL(KATEX_STYLESHEET_PATH, doc.baseURI).href;
  doc.head.appendChild(link);
  return link;
}
