// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'js-playground';
export const binding = {
    load: () => import('./js-playground').then((m) => m.JsPlayground)
};
