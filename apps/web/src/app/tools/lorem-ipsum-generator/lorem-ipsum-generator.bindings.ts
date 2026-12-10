// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'lorem-ipsum-generator';
export const binding = {
    load: () => import('./lorem-ipsum-generator').then((m) => m.LoremIpsumGenerator)
};
