// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'windows-features';
export const binding = {
    load: () => import('./windows-features').then((m) => m.WindowsFeaturesTool)
};
