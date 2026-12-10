// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'case-converter';
export const binding = {
    load: () => import('./case-converter').then((m) => m.CaseConverter)
};
