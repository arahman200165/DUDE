// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'cbor-viewer';
export const binding = {
    load: () => import('./cbor-viewer').then((m) => m.CborViewer)
};
