// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'unicode-code-point-converter';
export const binding = {
    load: () => import('./unicode-code-point-converter').then((m) => m.UnicodeCodePointConverter)
};
