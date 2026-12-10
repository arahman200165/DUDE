// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'env-diff';
export const binding = {
    load: () => import('./env-diff').then((m) => m.EnvDiff)
};
