// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'kubeconfig-inspector';
export const binding = {
    load: () => import('./kubeconfig-inspector').then((m) => m.KubeconfigInspector)
};
