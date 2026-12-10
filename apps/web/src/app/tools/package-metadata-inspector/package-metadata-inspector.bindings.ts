// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'package-metadata-inspector';
export const binding = {
    load: () => import('./package-metadata-inspector').then((m) => m.PackageMetadataInspector)
};
