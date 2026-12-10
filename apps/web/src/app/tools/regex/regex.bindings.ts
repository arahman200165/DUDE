// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'regex';
export const binding = {
    load: () => import('./regex').then((m) => m.Regex)
};
