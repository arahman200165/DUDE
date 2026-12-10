// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'jsonl-viewer';
export const binding = {
    load: () => import('./jsonl-viewer').then((m) => m.JsonlViewer)
};
