// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'flexbox-playground';
export const binding = {
    load: () => import('./flexbox-playground').then((m) => m.FlexboxPlayground)
};
