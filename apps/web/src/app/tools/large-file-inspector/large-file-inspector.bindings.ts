// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'large-file-inspector';
export const binding = {
    load: () => import('./large-file-inspector').then((m) => m.LargeFileInspectorTool)
};
