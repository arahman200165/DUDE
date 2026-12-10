// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'ini-formatter';
export const binding = {
    load: () => import('./ini-formatter').then((m) => m.IniFormatter)
};
