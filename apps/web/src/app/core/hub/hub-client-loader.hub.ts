/** Replacement for `hub-client-loader.ts` in the `hub` build configuration. */
export const loadHubClient = (): Promise<typeof import('@dude-devtools/api-client')> => import('@dude-devtools/api-client');
