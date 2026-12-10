// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'timezone-converter';
export const binding = {
    load: () => import('./timezone-converter').then((m) => m.TimezoneConverter)
};
