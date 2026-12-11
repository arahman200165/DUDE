/**
 * The PD-236 image file rules live in `@dude-devtools/savesphere/image-file` (pure, DOM-free), so the Android app, which may not import this browser package, validates a picked image
 * with the very same code. They are re-exported here so the web shell and the editor keep one import path.
 */
export * from '@dude-devtools/savesphere/image-file';
