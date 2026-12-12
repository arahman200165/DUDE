/**
 * The `./viewer` entry point of `@dude-devtools/savesphere-pdf` (32-SS4, Milestone 977, PD-225): the framework-free PDF viewer. Browser-only (DOM); pdf.js is passed in by the host, so this entry
 * never imports it at runtime. Nothing in `apps/hub`, `apps/device-agent` or `apps/mobile` may import this entry (`scripts/check-package-boundaries.mjs`).
 */
export * from './coordinates.js';
export * from './virtualization.js';
export * from './find.js';
export * from './outline.js';
export * from './errors.js';
export * from './selection.js';
export * from './session.js';
export * from './styles.js';
export * from './thumbnails.js';
export * from './types.js';
export * from './worker.js';
export * from './tools/index.js';
export { PdfViewer } from './pdf-viewer.js';
