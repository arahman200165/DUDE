#!/usr/bin/env node
/**
 * Guard: fails if a stale pre-rename product identifier ("DUDE" -> "DUDE-DevTools", PD-211) is
 * present in a tracked text file or tracked path. Exclusions, text detection and the path-rename
 * rules are shared with scripts/rename-product.mjs (historical records stay untouched).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isExcluded, isTextFile, listTracked, renamePath } from './rename-product.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LISTED = 200;

/**
 * One pattern per stale identifier. `paths: true` also checks tracked path strings.
 * The two `pages-*` patterns guard the retired GitHub Pages project site (PD-206): the web companion lives on
 * https://dudetools.top/. Genuine mentions of the old address (the owner runbook) belong in an excluded path.
 */
export const STALE_PATTERNS = [
  { id: 'scope', re: /@dude\//, paths: false }, // package scope
  { id: 'scope-regex', re: /@dude\\\//, paths: false }, // package scope inside regex literals
  { id: 'pages-url', re: /github\.io\/DUDE(?![\w-])/, paths: false }, // retired GitHub Pages project path
  { id: 'pages-host', re: /arahman200165\.github\.io/, paths: false }, // retired GitHub Pages host (redirects to the custom domain)
  { id: 'repo-url', re: /arahman200165\/DUDE(?![\w-])/, paths: false }, // GitHub repo URL
  { id: 'app-id', re: /io\.github\.arahman200165\.dude(?![\w-])/, paths: true }, // appId / applicationId / group
  { id: 'renderer-scheme', re: /\bdude-app\b/, paths: true }, // Electron renderer scheme
  { id: 'storage-ns', re: /\bdude:v1\b/, paths: false }, // storage namespace prefix
  { id: 'deep-link', re: /\bdude:\/\//, paths: false }, // OS deep-link scheme
  { id: 'deep-link-regex', re: /\bdude:\\\/\\\//, paths: false }, // deep-link scheme inside regex literals (dude:\/\/)
  { id: 'web-protocol', re: /web\+dude\b/, paths: false }, // web protocol handler
  { id: 'web-protocol-regex', re: /web\\\+dude\b/, paths: false }, // web protocol handler inside regex literals
  { id: 'hub-name', re: /\bdude-hub\b/, paths: true }, // Hub identifiers
  { id: 'agent-name', re: /\bdude-agent\b/, paths: true }, // device agent identifiers
  { id: 'hub-service', re: /\bDudeHub/, paths: true }, // Windows service / WinSW / Expo module
  { id: 'expo-module', re: /expo[./]modules[./]dude(hub|share|savespherecapture)\b/, paths: true },
  { id: 'desktop-image', re: /(?<![\w.-])dude\.exe\b/, paths: false }, // lower-case desktop image name
  { id: 'dist-dir', re: /\.\.\/dude\/browser|dist\/dude(?![\w-])/, paths: false }, // Angular build output dir
  { id: 'acronym', re: /Developer Utility Dashboard Engine/i, paths: false }, // expanded acronym
  { id: 'artifact-name', re: /\bDUDE-(Setup|Hub-Setup|Preview)\b|\bDUDE\.exe\b/, paths: false }, // installer/exe/APK file names (renamed DUDE-DevTools-*)
  { id: 'product-name-yml', re: /^productName:\s*DUDE\s*$/, paths: false }, // electron-builder productName
];

export function scan() {
  const hits = [];
  let scanned = 0;
  for (const p of listTracked()) {
    if (isExcluded(p)) continue;
    for (const sp of STALE_PATTERNS) {
      if (sp.paths && sp.re.test(p)) hits.push(`${p}: [path:${sp.id}] path contains stale name`);
    }
    if (renamePath(p) !== p && !hits.some((h) => h.startsWith(`${p}: [path`))) {
      hits.push(`${p}: [path] would be renamed to ${renamePath(p)}`);
    }
    if (!isTextFile(p)) continue;
    const abs = path.join(ROOT, p);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    scanned++;
    const text = fs.readFileSync(abs, 'utf8');
    if (!/dude|Developer Utility/i.test(text)) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\r$/, '');
      for (const sp of STALE_PATTERNS) {
        if (sp.re.test(line)) {
          hits.push(`${p}:${i + 1}: [${sp.id}] ${line.trim().slice(0, 200)}`);
          break;
        }
      }
    }
  }
  return { hits, scanned };
}

function main() {
  const { hits, scanned } = scan();
  if (hits.length === 0) {
    console.log(`check-stale-names: OK (${scanned} files scanned)`);
    return;
  }
  console.error(`check-stale-names: FAIL - ${hits.length} stale-name hits (run: node scripts/rename-product.mjs --apply)`);
  for (const h of hits.slice(0, MAX_LISTED)) console.error(h);
  if (hits.length > MAX_LISTED) console.error(`... and ${hits.length - MAX_LISTED} more`);
  console.error(`check-stale-names: total ${hits.length}`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
