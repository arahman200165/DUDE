// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'number-base';
export const binding = {
    load: () => import('./number-base').then((m) => m.NumberBase)
};
