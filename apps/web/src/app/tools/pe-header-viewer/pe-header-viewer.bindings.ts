// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'pe-header-viewer';
export const binding = {
    load: () => import('./pe-header-viewer').then((m) => m.PeHeaderViewer)
};
