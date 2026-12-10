// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'url-encode';
export const binding = {
    load: () => import('./url-encode').then((m) => m.UrlEncode)
};
