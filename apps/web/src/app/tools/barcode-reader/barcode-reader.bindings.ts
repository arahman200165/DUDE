// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'barcode-reader';
export const binding = {
    load: () => import('./barcode-reader').then((m) => m.BarcodeReader)
};
