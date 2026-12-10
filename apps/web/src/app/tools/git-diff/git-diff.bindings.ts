// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'git-diff';
export const binding = {
    load: () => import('./git-diff').then((m) => m.GitDiff)
};
