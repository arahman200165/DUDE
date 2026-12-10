// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'tls-inspector';
export const binding = {
    load: () => import('./tls-inspector').then((m) => m.TlsInspectorTool)
};
