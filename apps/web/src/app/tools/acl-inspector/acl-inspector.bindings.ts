// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'acl-inspector';
export const binding = {
    load: () => import('./acl-inspector').then((module) => module.AclInspectorTool)
};
