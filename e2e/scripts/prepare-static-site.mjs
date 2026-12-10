// Reproduces the real GitHub Pages layout locally: the web build (whose index.html has <base href="/">)
// is served from the site ROOT, as on the custom domain https://dudetools.top/ (PD-206). The build output
// already contains CNAME, the prerendered pages and 404.html (the client-rendered shell).
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const buildOutput = resolve(repoRoot, 'dist', 'dude-devtools', 'browser');
const siteRoot = resolve(here, '..', '.tmp', 'site');

if (!existsSync(buildOutput)) {
  console.error(`Build output not found at ${buildOutput}. Run "npm run build" first.`);
  process.exit(1);
}

rmSync(siteRoot, { recursive: true, force: true });
cpSync(buildOutput, siteRoot, { recursive: true });

console.log(`Prepared static site: ${buildOutput} -> ${siteRoot}`);
