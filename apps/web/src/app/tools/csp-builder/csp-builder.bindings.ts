// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'csp-builder';
export const binding = {
    load: () => import('./csp-builder').then((m) => m.CspBuilder)
};
