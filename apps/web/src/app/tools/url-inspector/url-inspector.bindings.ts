// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'url-inspector';
export const binding = {
    load: () => import('./url-inspector').then((m) => m.UrlInspector)
};
