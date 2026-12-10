// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'pkce-verifier';
export const binding = {
    load: () => import('./pkce-verifier').then((m) => m.PkceVerifier)
};
