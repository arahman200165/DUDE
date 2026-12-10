// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'invisible-char-scanner';
export const binding = {
    load: () => import('./invisible-char-scanner').then((m) => m.InvisibleCharScanner)
};
