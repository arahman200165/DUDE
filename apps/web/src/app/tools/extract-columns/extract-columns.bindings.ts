// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'extract-columns';
export const binding = {
    load: () => import('./extract-columns').then((m) => m.ExtractColumns)
};
