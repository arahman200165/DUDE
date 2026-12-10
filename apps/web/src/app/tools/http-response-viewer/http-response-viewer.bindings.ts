// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'http-response-viewer';
export const binding = {
    load: () => import('./http-response-viewer').then((m) => m.HttpResponseViewer)
};
