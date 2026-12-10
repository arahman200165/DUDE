// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'yaml-linter';
export const binding = {
    load: () => import('./yaml-linter').then((m) => m.YamlLinter)
};
