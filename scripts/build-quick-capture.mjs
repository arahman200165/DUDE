// Builds the quick-capture window's page (32-SS3, Milestone 901) into dist/electron/quick-capture/: the page script is bundled for the browser (the page is sandboxed and has no
// Node), and the HTML, the layout CSS and the app's generated theme tokens (apps/web/src/styles/theme.generated.css) are copied beside it. The sandboxed preload is bundled with the main process by `electron:compile` (apps/desktop/quick-capture/quick-capture-preload.ts).
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const src = path.join(root, 'apps/desktop/quick-capture');
const out = path.join(root, 'dist/electron/quick-capture');
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [path.join(src, 'quick-capture-page.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome130',
  outfile: path.join(out, 'quick-capture.js'),
  logLevel: 'info',
});
for (const file of ['quick-capture.html', 'quick-capture.css']) copyFileSync(path.join(src, file), path.join(out, file));
// The same generated tokens the app ships (`npm run generate:registry` regenerates them), so the window follows theme and contrast with no colour of its own.
copyFileSync(path.join(root, 'apps/web/src/styles/theme.generated.css'), path.join(out, 'theme.generated.css'));
