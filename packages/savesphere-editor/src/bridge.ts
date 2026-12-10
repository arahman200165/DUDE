/**
 * The Android WebView bridge protocol (PD-173) lives in `@dude-devtools/savesphere` (`bridge/`) since Milestone 881: it is dependency-free, so the React Native host
 * (Hermes, no Yjs, no `Buffer`) imports the same definition the editor in the WebView speaks. This module re-exports it so nothing in this package diverges;
 * `bridge.spec.ts` pins the document ceilings and the base64 text to the Yjs-side helpers.
 */
export * from '@dude-devtools/savesphere/bridge/index';
