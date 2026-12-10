// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'git-command-builder';
export const binding = {
    load: () => import('./git-command-builder').then((m) => m.GitCommandBuilder)
};
