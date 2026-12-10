// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'resx-tool';
export const binding = {
    load: () => import('./resx-tool').then((m) => m.ResxTool)
};
