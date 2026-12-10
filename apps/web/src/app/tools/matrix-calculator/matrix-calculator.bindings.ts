// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'matrix-calculator';
export const binding = {
    load: () => import('./matrix-calculator').then((m) => m.MatrixCalculatorTool)
};
