// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'installed-software';
export const binding = {
    load: () => import('./installed-software').then((m) => m.InstalledSoftwareTool)
};
