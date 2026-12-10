// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'resolution-calculator';
export const binding = {
    load: () => import('./resolution-calculator').then((m) => m.ResolutionCalculator)
};
