// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'expression-evaluator';
export const binding = {
    load: () => import('./expression-evaluator').then((m) => m.ExpressionEvaluator)
};
