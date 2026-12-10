// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'statistics-calculator';
export const binding = {
    load: () => import('./statistics-calculator').then((m) => m.StatisticsCalculator)
};
