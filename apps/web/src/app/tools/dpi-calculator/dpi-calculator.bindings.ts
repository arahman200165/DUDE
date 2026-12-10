// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'dpi-calculator';
export const binding = {
    load: () => import('./dpi-calculator').then((m) => m.DpiCalculator)
};
