// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'cron';
export const binding = {
    load: () => import('./cron').then((m) => m.Cron)
};
