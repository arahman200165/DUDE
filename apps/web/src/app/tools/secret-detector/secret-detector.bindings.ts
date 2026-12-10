// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'secret-detector';
export const binding = {
    load: () => import('./secret-detector').then((m) => m.SecretDetector)
};
