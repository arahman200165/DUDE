// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'base-n-encoder';
export const binding = {
    load: () => import('./base-n-encoder').then((m) => m.BaseNEncoder)
};
