// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'xml-csv';
export const binding = {
    load: () => import('./xml-csv').then((m) => m.XmlCsv)
};
