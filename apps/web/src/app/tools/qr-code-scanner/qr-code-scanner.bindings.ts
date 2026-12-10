// Angular-only loaders; metadata is owned by @dude-devtools/tool-registry.
export const bindingId = 'qr-code-scanner';
export const binding = {
    load: () => import('./qr-code-scanner').then((m) => m.QrCodeScanner)
};
