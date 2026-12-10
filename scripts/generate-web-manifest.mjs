// Generates apps/web/public/manifest.webmanifest (DUDE_PRD.md §21 Phase 26 Item 9) from tool manifests, so
// installed-PWA metadata can't drift from the registry:
// - `shortcuts`: tools opting in with `pwaShortcut: { order }`, in ascending order.
// - `file_handlers`: every extension a tool claims through `desktopOpen.extensions`, the same
//   source as the desktop installer's file associations (scripts/generate-file-associations.mjs),
//   so web "Open with DUDE-DevTools" and desktop Explorer "Open with" cover the same types. Launched files
//   are consumed by core/pwa/pwa-launch.service.ts.
// - `protocol_handlers`: web+dudedevtools:// → /open-link (core/deep-link/open-link.guard.ts), the web
//   twin of desktop dude-devtools:// links.
//
// `id` and `scope` are the site root and `start_url` is the Deck at `/app` (PD-210: `/` is the public landing page, which an installed app skips). Navigation
// URLs are root-absolute because the web build and the Hub both serve from the origin root (base href `/`); icon and screenshot `src` stay relative to the manifest.
//
// The Hub build gets its own manifest, apps/hub/web-static/manifest.hub.webmanifest (linked by index.hub.html, copied into the Hub web build by
// scripts/add-hub-static.mjs): the same manifest plus a POST multipart `share_target` for SaveSphere capture (32-SS3, Milestone 900, PD-187). The GitHub
// Pages manifest above never has one (the Pages companion is anonymous and has no capture queue); `core/pwa/web-manifest.spec.ts` checks both.
//
// Usage: node scripts/generate-web-manifest.mjs (chained into `npm run generate:registry`)

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifests } from './tool-manifests.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS_DIR = path.join(ROOT, 'apps/web/src/app/tools');
const MANIFEST_PATH = path.join(ROOT, 'apps/web/public/manifest.webmanifest');
const HUB_MANIFEST_PATH = path.join(ROOT, 'apps/hub/web-static/manifest.hub.webmanifest');
const MAX_SHORTCUTS = 10;

function findManifests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findManifests(full);
    return entry.name.endsWith('.manifest.ts') ? [full] : [];
  });
}

const field = (text, name) => text.match(new RegExp(`\\n  ${name}:\\s*'((?:[^'\\\\]|\\\\.)*)'`))?.[1]?.replace(/\\(.)/g, '$1');

const tools = readManifests().map(({metadata}) => ({
  ...metadata, shortcutOrder: metadata.pwaShortcut?.order ?? NaN,
  extensions: metadata.desktopOpen?.extensions ?? [],
}));

const shortcuts = tools
  .filter((tool) => Number.isFinite(tool.shortcutOrder))
  .sort((a, b) => a.shortcutOrder - b.shortcutOrder || a.id.localeCompare(b.id));
if (shortcuts.length > MAX_SHORTCUTS) {
  throw new Error(`${shortcuts.length} tools declare pwaShortcut; browsers show only a few, so the cap is ${MAX_SHORTCUTS}.`);
}

const extensions = [...new Set(tools.flatMap((tool) => tool.extensions))].sort();
const sizes = [72, 96, 128, 144, 152, 192, 384, 512];

const manifest = {
  id: '/',
  name: 'DUDE-DevTools — your everyday developer toolbox',
  short_name: 'DUDE-DevTools',
  description:
    'The zero-install web companion to Desktop DUDE-DevTools: a dense deck of local developer utilities that runs in your browser and keeps working offline.',
  categories: ['developer', 'productivity', 'utilities'],
  theme_color: '#0a0e14',
  background_color: '#0a0e14',
  display: 'standalone',
  scope: '/',
  start_url: '/app',
  launch_handler: { client_mode: ['focus-existing', 'auto'] },
  icons: [
    ...sizes.map((size) => ({ src: `icons/icon-${size}x${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any' })),
    { src: 'icons/icon-maskable.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
  ],
  screenshots: [
    { src: 'screenshots/deck-wide.png', sizes: '1280x800', type: 'image/png', form_factor: 'wide', label: 'The DUDE-DevTools tool deck' },
  ],
  shortcuts: shortcuts.map((tool) => ({
    name: tool.title,
    short_name: tool.shortTitle ?? tool.title,
    description: tool.description,
    url: tool.route,
    icons: [{ src: 'icons/icon-96x96.png', sizes: '96x96', type: 'image/png' }],
  })),
  file_handlers: extensions.length ? [{ action: '/app', accept: { 'text/plain': extensions } }] : [],
  protocol_handlers: [{ protocol: 'web+dudedevtools', url: '/open-link?u=%s' }],
};

// The one route the Hub worker answers (hub-share-target.js SHARE_PATH). The file types are what a SaveSphere capture may hold: any file is a File item.
const SHARE_ACTION = '/savesphere/share-target';
const SHARE_FILE_TYPES = ['image/*', 'audio/*', 'video/*', 'text/*', 'application/*'];
const hubManifest = {
  ...manifest,
  share_target: {
    action: SHARE_ACTION,
    method: 'POST',
    enctype: 'multipart/form-data',
    params: { title: 'title', text: 'text', url: 'url', files: [{ name: 'files', accept: SHARE_FILE_TYPES }] },
  },
};

function write(file, data, label) {
  const content = `${JSON.stringify(data, null, 2)}\n`;
  let previous = '';
  try {
    previous = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    // First run.
  }
  if (previous === content) {
    console.log(`${label} already up to date (${shortcuts.length} shortcuts, ${extensions.length} file types).`);
  } else {
    writeFileSync(file, content, 'utf8');
    console.log(`Regenerated ${label}: ${shortcuts.length} shortcuts, ${extensions.length} file types.`);
  }
}

write(MANIFEST_PATH, manifest, 'manifest.webmanifest');
write(HUB_MANIFEST_PATH, hubManifest, 'manifest.hub.webmanifest');
