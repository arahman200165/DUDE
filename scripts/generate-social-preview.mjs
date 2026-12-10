// Renders the DUDE-DevTools social cards from one HTML template (single source of truth):
//   docs/assets/social-preview.png        1280x640  (GitHub repository social preview)
//   apps/web/public/og-image.png          1200x630  (Open Graph / Twitter link-preview card)
//
// The icon glyph and colors come from the brand SVGs (DUDE_logo_icon.svg and the primary
// lockup in generate-brand-assets.mjs). Tool counts are read from the registry manifests at
// runtime. No network access: everything is inlined, Chromium comes from @playwright/test.
//
// Manual script (`npm run generate:social`); deliberately NOT part of generate:registry or
// check:generated because PNG rasterization differs slightly across machines.
//
// Usage: node scripts/generate-social-preview.mjs

import { chromium } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readManifests } from './tool-manifests.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUTPUTS = [
  { file: path.join(ROOT, 'docs', 'assets', 'social-preview.png'), width: 1280, height: 640 },
  { file: path.join(ROOT, 'apps', 'web', 'public', 'og-image.png'), width: 1200, height: 630 },
];

// Brand colors (DUDE_logo_icon.svg / DUDE_logo_primary.svg). Hex is fine here: this renders a
// raster, it is not app styling.
const BRAND = {
  bg: '#07111D',
  bgGlow: '#0E2238',
  text: '#F4F7FB',
  muted: '#A9BACD',
  rule: '#26384C',
  cyan: '#38D8FF',
  violet: '#8B5CF6',
};

const TAGLINE_LEAD = 'Your everyday developer toolbox.';
const TAGLINE_SUB = 'Hundreds of tools. One workspace. Your data stays yours.';
const DOMAIN = 'dudetools.top';

// Tools that stay available in the browser even though a manifest declares a platform
// capability with `web: 'unavailable'`. Mirrors PD-208 and the allow-list in generate-seo.
const WEB_ALLOW_LIST = new Set(['regex', 'markdown-workspace', 'git-diff', 'hash-manifest', 'html-preview']);

// A tool runs in the browser unless one of its platform capabilities declares
// `web: 'unavailable'` (and it is not on the allow-list above).
function isWebCapable(metadata) {
  if (WEB_ALLOW_LIST.has(metadata.id)) return true;
  const caps = Array.isArray(metadata.capabilities) ? metadata.capabilities : [];
  return !caps.some((c) => c && c.kind === 'platform' && c.web === 'unavailable');
}

function countTools() {
  const manifests = readManifests().map((m) => m.metadata);
  return { total: manifests.length, web: manifests.filter(isWebCapable).length };
}

// Icon glyph (no rounded background tile) from DUDE_logo_icon.svg, so it sits on the card bg.
function glyphFromIconSvg(iconSvg) {
  const match = iconSvg.match(/<g transform="[^"]*">([\s\S]*?)<\/g>/);
  if (!match) throw new Error('DUDE_logo_icon.svg: glyph group not found');
  return match[1];
}

function buildHtml({ width, height }, { total, web }, glyph) {
  const compact = width < 1280;
  const stats = [
    `<b>${total}</b> tools`,
    `<b>${web}</b> in your browser`,
    'offline PWA + Windows app',
    'MIT',
  ]
    .map((s) => `<span>${s}</span>`)
    .join('<i class="dot"></i>');
  // The glyph occupies roughly x 20..218, y 8..248 in its own 0..~260 space.
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:${width}px;height:${height}px;overflow:hidden;background:${BRAND.bg}}
  body{position:relative;font-family:"Inter","Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,"Liberation Sans",sans-serif;color:${BRAND.text};
    background:radial-gradient(900px 520px at 22% 38%,${BRAND.bgGlow} 0%,${BRAND.bg} 70%)}
  .bar{position:absolute;left:0;right:0;top:0;height:6px;background:linear-gradient(90deg,${BRAND.cyan},${BRAND.violet})}
  .stage{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:0 ${compact ? 96 : 104}px}
  .lockup{display:flex;align-items:center;gap:${compact ? 44 : 48}px}
  .glyph{flex:none;width:${compact ? 176 : 188}px;height:${compact ? 190 : 202}px}
  .word{display:flex;flex-direction:column}
  .dude{font-size:${compact ? 146 : 156}px;font-weight:800;letter-spacing:12px;line-height:1;margin-left:-4px}
  .dev{margin-top:12px;font-family:"JetBrains Mono","SFMono-Regular",Consolas,"Liberation Mono",monospace;font-size:${compact ? 30 : 32}px;font-weight:600;letter-spacing:15px;color:${BRAND.muted}}
  .rule{height:2px;width:100%;margin:${compact ? 34 : 36}px 0 ${compact ? 28 : 30}px;background:${BRAND.rule};border-radius:1px}
  .lead{font-size:${compact ? 38 : 40}px;font-weight:700;letter-spacing:-0.2px;line-height:1.2}
  .sub{margin-top:8px;font-size:${compact ? 26 : 27}px;color:${BRAND.muted};line-height:1.3}
  .stats{margin-top:${compact ? 26 : 28}px;display:flex;align-items:center;gap:16px;font-size:${compact ? 22 : 23}px;color:${BRAND.muted};white-space:nowrap}
  .stats b{color:${BRAND.cyan};font-weight:700}
  .dot{width:6px;height:6px;border-radius:50%;background:${BRAND.violet};display:inline-block}
  .domain{position:absolute;right:${compact ? 96 : 104}px;bottom:${compact ? 44 : 48}px;font-family:"JetBrains Mono","SFMono-Regular",Consolas,"Liberation Mono",monospace;font-size:26px;font-weight:600;color:${BRAND.cyan};letter-spacing:1px}
</style></head><body>
  <div class="bar"></div>
  <div class="stage">
    <div class="lockup">
      <svg class="glyph" viewBox="0 0 238 256" xmlns="http://www.w3.org/2000/svg">${glyph}</svg>
      <div class="word"><div class="dude">DUDE</div><div class="dev">DEVTOOLS</div></div>
    </div>
    <div class="rule"></div>
    <div class="lead">${TAGLINE_LEAD}</div>
    <div class="sub">${TAGLINE_SUB}</div>
    <div class="stats">${stats}</div>
  </div>
  <div class="domain">${DOMAIN}</div>
</body></html>`;
}

async function main() {
  const counts = countTools();
  const glyph = glyphFromIconSvg(await readFile(path.join(ROOT, 'DUDE_logo_icon.svg'), 'utf8'));
  const browser = await chromium.launch();
  try {
    for (const out of OUTPUTS) {
      const page = await browser.newPage({ viewport: { width: out.width, height: out.height }, deviceScaleFactor: 1 });
      await page.setContent(buildHtml(out, counts, glyph), { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      const png = await page.screenshot({ clip: { x: 0, y: 0, width: out.width, height: out.height } });
      await page.close();
      await mkdir(path.dirname(out.file), { recursive: true });
      await writeFile(out.file, png);
      console.log(`wrote ${path.relative(ROOT, out.file)} (${out.width}x${out.height}, ${png.length} bytes)`);
    }
    console.log(`counts: ${counts.total} tools, ${counts.web} web-capable`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
