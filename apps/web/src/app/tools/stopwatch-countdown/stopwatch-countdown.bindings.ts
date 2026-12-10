// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'stopwatch-countdown';
export const binding = {
    load: () => import('./stopwatch-countdown').then((m) => m.StopwatchCountdown)
};
