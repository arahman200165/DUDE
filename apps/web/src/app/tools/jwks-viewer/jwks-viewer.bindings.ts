// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'jwks-viewer';
export const binding = {
    load: () => import('./jwks-viewer').then((m) => m.JwksViewer)
};
