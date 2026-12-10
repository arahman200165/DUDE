// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'rot-cipher';
export const binding = {
    load: () => import('./rot-cipher-tool').then((m) => m.RotCipherTool)
};
