// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'encoding-detector';
export const binding = {
    load: () => import('./encoding-detector').then((m) => m.EncodingDetector)
};
