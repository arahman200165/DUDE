/**
 * Reads the bundled editor page (`assets/savesphere-editor/index.html`, built by `npm run build:webview -w @dude-devtools/savesphere-editor` and checked by `check:webview`) as text,
 * so the WebView can load it inline with the blank origin and needs no file access. Metro treats `.html` as an asset; `expo-asset` copies it to the cache (a release build holds
 * it in the APK) and `expo-file-system` reads it. Loaded lazily and once: nothing native or large loads until a note is opened in the editor.
 */
let cached: Promise<string> | null = null;

export function loadEditorHtml(): Promise<string> {
  cached ??= (async () => {
    const [{ Asset }, system, module] = await Promise.all([import('expo-asset'), import('expo-file-system'), import('../../../assets/savesphere-editor/index.html')]);
    const asset = Asset.fromModule(module.default);
    await asset.downloadAsync();
    const uri = asset.localUri ?? asset.uri;
    const html = await new system.File(uri).text();
    if (!html.includes('<div id="editor">')) throw new Error('The editor page is missing or damaged.');
    return html;
  })().catch((error: unknown) => {
    cached = null;
    throw error;
  });
  return cached;
}
