/**
 * Reads the bundled PDF page (`assets/savesphere-pdf/index.html`, built by `npm run build:pdf-webview -w @dude-devtools/savesphere-editor` and checked by `check:pdf-webview`) as text, like the editor
 * page (`editor-host/load-bundle.ts`): Metro treats `.html` as an asset, `expo-asset` copies it to the cache and `expo-file-system` reads it, so the WebView loads it inline with the blank origin and
 * needs no file access. Loaded lazily and once: nothing large loads until a PDF is opened.
 */
let cached: Promise<string> | null = null;

export function loadPdfHtml(): Promise<string> {
  cached ??= (async () => {
    const [{ Asset }, system, module] = await Promise.all([import('expo-asset'), import('expo-file-system'), import('../../../assets/savesphere-pdf/index.html')]);
    const asset = Asset.fromModule(module.default);
    await asset.downloadAsync();
    const uri = asset.localUri ?? asset.uri;
    const html = await new system.File(uri).text();
    if (!html.includes('<div id="viewer">')) throw new Error('The PDF page is missing or damaged.');
    return html;
  })().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  return cached;
}
