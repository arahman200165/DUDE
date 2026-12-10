// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'jwt-expiration-visualizer';
export const binding = {
    load: () => import('./jwt-expiration-visualizer').then((m) => m.JwtExpirationVisualizer)
};
