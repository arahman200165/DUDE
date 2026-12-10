// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'jwt';
export const binding = {
    load: () => import('./jwt').then((m) => m.Jwt)
};
