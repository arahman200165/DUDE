#!/usr/bin/env node
/**
 * Product rename codemod: "DUDE" -> "DUDE-DevTools" (decision PD-211, docs/delivery/PHASE32DX_PLAN.md).
 *
 *   node scripts/rename-product.mjs                 dry run (default), writes the markdown report only
 *   node scripts/rename-product.mjs --apply         write content edits, then `git mv` path renames
 *   node scripts/rename-product.mjs --report <p>    report path (default below)
 *   node scripts/rename-product.mjs --self-test     rule idempotency + expectation self-test
 *
 * Tracked files only (`git ls-files -z`). Text is decided by an extension allow-list (never by NUL
 * detection: apps/hub/src/savesphere/docs/materializer.ts holds literal NUL bytes and is text).
 * Files are read/written as UTF-8 with CRLF and BOM preserved; a file that does not round-trip as
 * UTF-8 is treated as binary and skipped. Idempotent: a second --apply changes nothing.
 *
 * Exports EXCLUDES / isExcluded / isTextFile / RULES / PATH_RULES so check-stale-names.mjs reuses them.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REPORT =
  'C:/Users/arahm/AppData/Local/Temp/claude/s/687511294258/scratchpad/rename-dry-run.md';

// ---------------------------------------------------------------------------------------------
// Exclusions: historical records and the tooling that necessarily contains the old names.
// ---------------------------------------------------------------------------------------------
export const EXCLUDES = [
  /^docs\/history\//,
  /^docs\/delivery\/PHASE[^/]*\.md$/,
  /^docs\/delivery\/spikes\//,
  /^scripts\/prd-audit\//,
  /^docs\/delivery\/DOMAIN_RUNBOOK\.md$/, // the owner runbook legitimately names the owner-level github.io host (the www CNAME target)
  /^CHANGELOG\.md$/, // generated from the milestone commit history, which keeps the old names
  /^apps\/desktop\/__fixtures__\//,
  /^scripts\/rename-product\.mjs$/,
  /^scripts\/check-stale-names\.mjs$/,
];
export const isExcluded = (p) => EXCLUDES.some((re) => re.test(p));

// ---------------------------------------------------------------------------------------------
// Text detection (extension allow-list; basenames for extension-less files).
// ---------------------------------------------------------------------------------------------
const TEXT_EXTS = new Set(
  (
    'ts tsx mts cts js mjs cjs jsx json jsonc json5 md mdx html htm css scss yml yaml xml nsi nsh kt kts gradle java ' +
    'cpp h hpp c cc ps1 psm1 psd1 sh bash txt svg toml properties cnf conf ini webmanifest patch editorconfig ' +
    'gitignore gitattributes npmrc nvmrc dockerignore prettierrc prettierignore eslintignore bat cmd plist ' +
    'entitlements pro sql csv tsv env example sample iss wxs wxi rc xsd xslt'
  ).split(/\s+/),
);
const TEXT_BASENAMES = new Set([
  'dockerfile',
  'license',
  'licence',
  'notice',
  'makefile',
  'codeowners',
  '.npmrc',
  '.nvmrc',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.dockerignore',
  '.prettierrc',
  '.prettierignore',
  '.eslintignore',
  '.browserslistrc',
  '.env',
]);
export function isTextFile(p) {
  const base = path.posix.basename(p).toLowerCase();
  if (TEXT_BASENAMES.has(base) || base.startsWith('dockerfile')) return true;
  const ext = path.posix.extname(base).slice(1);
  return TEXT_EXTS.has(ext);
}

// ---------------------------------------------------------------------------------------------
// Rules. scope: 'all' | 'code' | 'root' (package.json + package-lock.json only).
// ---------------------------------------------------------------------------------------------
const CODE_PREFIXES = [
  'apps/', 'packages/', 'native/', 'build/', 'scripts/', 'workers/', 'e2e/', 'tests/', 'perf/', '.github/',
];
const CODE_FILES = new Set(['electron-builder.yml', 'package.json', 'angular.json']);
export function isCodeScope(p) {
  if (p.endsWith('.md')) return false;
  return CODE_FILES.has(p) || CODE_PREFIXES.some((x) => p.startsWith(x));
}
const isRootScope = (p) => p === 'package.json' || p === 'package-lock.json';
export function inScope(rule, p) {
  if (rule.skip?.some((re) => re.test(p))) return false;
  if (rule.scope === 'all') return true;
  if (rule.scope === 'code') return isCodeScope(p);
  if (rule.scope === 'root') return isRootScope(p);
  return false;
}

const R = (id, pattern, replacement, scope, description, skip) => ({ id, pattern, replacement, scope, description, skip });

// Rule 20 skip-list: test vectors / fixed data, not product text (other rules still apply).
export const RULE20_SKIP = [
  /^packages\/tool-engine\/src\/tools\/aes-encrypt-decrypt\/aes-cipher\.spec\.ts$/,
  /^packages\/tool-engine\/src\/tools\/chacha20-poly1305\/chacha-cipher\.spec\.ts$/,
  /^apps\/web\/src\/app\/core\/parity\/web-desktop-parity\.spec\.ts$/, // base64 fixture decodes to "Hello, DUDE!"
  /^packages\/tool-engine\/src\/tools\/base64\/base64\.parity-fixtures\.ts$/, // base64 fixture decodes to "Hello, DUDE!"
  /^apps\/web\/public\/brand\/dude-logo-lockup(-light)?\.svg$/, // wordmark keeps "DUDE" (PD-211 lockup)
  /^scripts\/generate-brand-assets\.mjs$/, // wordmark keeps "DUDE" (PD-211 lockup)
  /(^|\/)csr-logic\.spec\.ts$/,
  /(^|\/)barcode-render(\.spec)?\.ts$/,
  /(^|\/)tools\/ascii-art-generator\//,
  /^packages\/tool-engine\/src\/tools\/json-flatten\/json-flatten-transform\.spec\.ts$/,
  /^packages\/tool-engine\/src\/tools\/properties-parser\/properties-convert\.spec\.ts$/,
  /^packages\/tool-engine\/src\/tools\/yaml-json\/yaml-convert\.spec\.ts$/,
  /^apps\/mobile\/src\/tools\/qr-code-generator\/qr-code-generator-mobile\.spec\.ts$/,
  /^scripts\/check-portable-consumption\.mjs$/,
  /^e2e\/barcode-reader\.spec\.ts$/,
  /^e2e\/scripts\/prepare-static-site\.mjs$/,
  /^e2e\/scripts\/static-server\.mjs$/,
  /^apps\/desktop\/network-tls\.spec\.ts$/, // asserts CNs of the unrenamed apps/desktop/__fixtures__ TLS certs
  /^apps\/desktop\/device-store\/hub-web-bridge\.confirmation-boundary\.spec\.ts$/, // asserts the CN of the unrenamed __fixtures__ root cert
  /^apps\/hub\/src\/savesphere\/savesphere-ss3-asbuilt-audit\.spec\.ts$/, // matches PD-202 row text in the unrenamed docs/delivery/PHASE32SS3_PLAN.md
];

export const RULES = [
  R('1', /DUDE — Developer Utility Dashboard Engine/g, 'DUDE-DevTools — your everyday developer toolbox', 'all', 'Full product tagline'),
  R('2', /Developer Utility Dashboard Engine/g, 'Everyday developer toolbox', 'all', 'Expanded acronym'),
  R('3', /@dude\\\//g, '@dude-devtools\\/', 'all', 'Package scope inside regex literals (@dude\\/)'),
  R('4', /@dude\//g, '@dude-devtools/', 'all', 'Package scope'),
  R('5', /arahman200165\/DUDE(?![\w-])/g, 'arahman200165/DUDE-DevTools', 'all', 'GitHub repo URL (github.io/DUDE untouched)'),
  R('6', /io\.github\.arahman200165\.dude(?![\w-])/g, 'top.dudetools', 'all', 'Electron appId / Android applicationId / Gradle group'),
  R('7', /\bdude-app\b/g, 'dude-devtools-app', 'all', 'Electron renderer scheme'),
  R('8', /\bdude:v1\b/g, 'dude-devtools:v1', 'all', 'Storage namespace prefix / IndexedDB names'),
  R('9', /(?<!web\+)\bdude:\/\//g, 'dude-devtools://', 'all', 'OS deep-link scheme'),
  R('9b', /(?<!web\\\+)\bdude:\\\/\\\//g, 'dude-devtools:\\/\\/', 'all', 'OS deep-link scheme inside regex literals (dude:\\/\\/)'),
  R('10', /(['"`])dude:\1/g, '$1dude-devtools:$1', 'all', "Protocol literal like 'dude:'"),
  R('11', /web\+dude\b/g, 'web+dudedevtools', 'all', 'Web protocol handler'),
  R('11b', /web\\\+dude\b/g, 'web\\+dudedevtools', 'all', 'Web protocol handler inside regex literals (web\\+dude)'),
  R('12', /\bdude-hub\b/g, 'dude-devtools-hub', 'all', 'Hub identifiers'),
  R('13', /\bdude-agent\b/g, 'dude-devtools-agent', 'all', 'Device agent identifiers'),
  R('14', /\bDudeHub/g, 'DudeDevToolsHub', 'all', 'Windows service / WinSW / Expo module DudeHub*'),
  R('15a', /\bDUDEHub\b/g, 'DUDEDevToolsHub', 'all', 'DUDEHub'),
  R('15b', /\bDUDEDeviceAgent\b/g, 'DUDEDevToolsDeviceAgent', 'all', 'DUDEDeviceAgent'),
  R('16a', /\bDudeShare/g, 'DudeDevToolsShare', 'all', 'DudeShare*'),
  R('16b', /\bDudeSaveSphereCapture/g, 'DudeDevToolsSaveSphereCapture', 'all', 'DudeSaveSphereCapture*'),
  R('17', /expo([./])modules([./])dude(hub|share|savespherecapture)\b/g, 'expo$1modules$2dudedevtools$3', 'all', 'Expo module package/dir names'),
  R('18a', /\bdude-share\b/g, 'dude-devtools-share', 'all', 'dude-share'),
  R('18b', /\bdude-savesphere-capture\b/g, 'dude-devtools-savesphere-capture', 'all', 'dude-savesphere-capture'),
  R('18c', /\bdude-savesphere-mail\b/g, 'dude-devtools-savesphere-mail', 'all', 'dude-savesphere-mail'),
  R('18d', /\bdude-preview\b/g, 'dude-devtools-preview', 'all', 'dude-preview'),
  R('18e', /\bdude-collab-relay\b/g, 'dude-devtools-collab-relay', 'all', 'dude-collab-relay'),
  R('18f', /\bdude-device\.db\b/g, 'dude-devtools-device.db', 'all', 'dude-device.db'),
  R('18g', /\bdude-mobile\.db\b/g, 'dude-devtools-mobile.db', 'all', 'dude-mobile.db'),
  R('18h', /(?<![\w.-])dude\.db\b/g, 'dude-devtools.db', 'all', 'dude.db'),
  R('19', /dist\/dude(?![\w-])/g, 'dist/dude-devtools', 'all', 'Build output dir dist/dude'),
  R('19b', /\.\.\/dude\/browser/g, '../dude-devtools/browser', 'all', 'Relative path to the Angular build output (../dude/browser)'),
  R('19c', /(['"])dude\1(\s*,\s*['"]browser['"])/g, '$1dude-devtools$1$2', 'all', "Path segments 'dude', 'browser'"),
  R('18i', /(?<![\w.-])dude\.exe\b/g, 'dude-devtools.exe', 'all', 'Desktop image name dude.exe'),
  R('20', /(?<![/\w-])DUDE(?![\w/]|-DevTools)/g, 'DUDE-DevTools', 'code', 'User-visible product name in code/config', RULE20_SKIP),
  R('21', /"name": "dude"/g, '"name": "dude-devtools"', 'root', 'Root package name (package.json + package-lock.json)'),
];

/** Rules applied to tracked path strings (not 4, not 20). */
export const PATH_RULE_IDS = new Set([
  '6', '7', '12', '13', '14', '15a', '15b', '16a', '16b', '17',
  '18a', '18b', '18c', '18d', '18e', '18f', '18g', '18h',
]);
export const PATH_RULES = RULES.filter((r) => PATH_RULE_IDS.has(r.id));

export function renamePath(p) {
  let out = p;
  for (const r of PATH_RULES) out = out.replace(r.pattern, r.replacement);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------------------------
export function listTracked() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 1 << 28 });
  return out.toString('utf8').split('\0').filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Core engine
// ---------------------------------------------------------------------------------------------
const HAS_DUDE = /dude|Developer Utility/i;
const NEW_TOKENS = /DudeDevTools|DUDEDevTools|dudedevtools|dude-devtools|DUDE-DevTools|dudetools/g;
const MISS_DETECT = /\bdude\b|\bDUDE\b|\bDude\b|DUDE_|Dude[A-Z]|\bdude[A-Z]/;

/** Apply rules to one line. Calls onMatch(rule, matchIndexInLineBefore, matchLength, lineBefore, lineAfter). */
function applyToLine(line, p, rules, onMatch) {
  if (!HAS_DUDE.test(line)) return line;
  let cur = line;
  for (const rule of rules) {
    if (!inScope(rule, p)) continue;
    const first = new RegExp(rule.pattern.source, rule.pattern.flags).exec(cur);
    if (!first) continue;
    const count = [...cur.matchAll(rule.pattern)].length;
    const next = cur.replace(rule.pattern, rule.replacement);
    onMatch?.(rule, first.index, first[0].length, cur, next, count);
    cur = next;
  }
  return cur;
}

export function applyToText(text, p, rules = RULES, onMatch) {
  if (!HAS_DUDE.test(text)) return text;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    lines[i] = applyToLine(lines[i], p, rules, onMatch ? (...a) => onMatch(i + 1, ...a) : undefined);
  }
  return lines.join('\n');
}

function classify(line, p) {
  if (/--dude-/.test(line)) return 'css-var (--dude-)';
  if (/window\.dude|globalThis\.dude|\(window,\s*'dude'|window as .*\bdude\b|\{ dude\??:/.test(line)) return 'window.dude';
  if (/['"`]dude['"`]/.test(line)) return "quoted 'dude' literal (bridge/scheme/kind/dir)";
  if (/--[a-z-]*dude|\bdude\.[a-z]/.test(line)) return 'dude.<word> / --flag-dude (exe, crypto domain, fixtures)';
  if (/\bdude:[a-z]/.test(line)) return 'ipc dude:<word>';
  if (/DUDE_/.test(line)) return 'env DUDE_';
  if (/\bdude-[a-z]/.test(line)) return 'class dude-xxx';
  if (/Dude[A-Z]|\bdude[A-Z]/.test(line)) return 'DudeXxx identifier';
  if (/github\.io\/DUDE|\/DUDE\b|\bDUDE\//.test(line)) return 'base path /DUDE';
  if (p.endsWith('.md')) return 'md prose (rule 20 is code-scope only)';
  return 'other';
}

const topDir = (p) => (p.includes('/') ? p.split('/')[0] + '/' : '(root)');
const clip = (s, n = 170) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function plan() {
  const tracked = listTracked();
  const trackedSet = new Set(tracked);
  const stats = new Map(RULES.map((r) => [r.id, { matches: 0, files: new Set(), samples: [], perFile: new Map() }]));
  const changes = []; // {path, before, after}
  const misses = new Map(); // class -> {count, samples[]}
  const skippedBinary = new Map(); // ext -> {files, withDude}
  const nonUtf8 = [];
  let scanned = 0;
  let excludedCount = 0;

  for (const p of tracked) {
    const abs = path.join(ROOT, p);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (isExcluded(p)) {
      excludedCount++;
      continue;
    }
    if (!isTextFile(p)) {
      const ext = path.posix.extname(p).slice(1).toLowerCase() || '(none:' + path.posix.basename(p) + ')';
      const e = skippedBinary.get(ext) ?? { files: 0, withDude: [] };
      e.files++;
      if (st.size < 8_000_000) {
        const buf = fs.readFileSync(abs);
        if (buf.indexOf('dude') >= 0 || buf.indexOf('DUDE') >= 0 || buf.indexOf('Dude') >= 0) e.withDude.push(p);
      }
      skippedBinary.set(ext, e);
      continue;
    }
    const buf = fs.readFileSync(abs);
    const before = buf.toString('utf8');
    if (!Buffer.from(before, 'utf8').equals(buf)) {
      nonUtf8.push(p);
      continue;
    }
    scanned++;
    const after = applyToText(before, p, RULES, (lineNo, rule, idx, len, lb, la, count) => {
      const s = stats.get(rule.id);
      s.matches += count;
      s.files.add(p);
      const n = s.perFile.get(p) ?? 0;
      if (s.samples.length < 8 && n < 2) {
        s.perFile.set(p, n + 1);
        const a = Math.max(0, idx - 35);
        const b = Math.min(lb.length, idx + len + 45);
        const delta = la.length - lb.length;
        s.samples.push(`${p}:${lineNo}: \`${clip(lb.slice(a, b).trim(), 150)}\` → \`${clip(la.slice(a, b + delta).trim(), 150)}\``);
      }
    });
    if (after !== before) changes.push({ path: p, before, after });

    // Possible misses: lines still matching after simulated rules.
    if (HAS_DUDE.test(after)) {
      const lines = after.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const stripped = lines[i].replace(NEW_TOKENS, '');
        if (!MISS_DETECT.test(stripped)) continue;
        const cls = classify(stripped, p);
        const m = misses.get(cls) ?? { count: 0, files: new Set(), samples: [] };
        m.count++;
        m.files.add(p);
        if (cls === 'other' && m.samples.length < 40 && !m.samples.some((x) => x.startsWith(p + ':'))) {
          m.samples.push(`${p}:${i + 1}: ${clip(lines[i].trim())}`);
        }
        misses.set(cls, m);
      }
    }
  }

  const renames = [];
  const collisions = [];
  const targets = new Map();
  for (const p of tracked) {
    if (isExcluded(p)) continue;
    const to = renamePath(p);
    if (to === p) continue;
    renames.push({ from: p, to });
    if (trackedSet.has(to) || targets.has(to)) collisions.push({ from: p, to });
    targets.set(to, p);
  }
  return { tracked, stats, changes, misses, skippedBinary, nonUtf8, renames, collisions, scanned, excludedCount };
}

function buildReport(res, mode) {
  const L = [];
  L.push(`# Product rename codemod ${mode}`);
  L.push('');
  L.push(`Tracked files: ${res.tracked.length}; text files scanned: ${res.scanned}; excluded: ${res.excludedCount}; files with content changes: ${res.changes.length}; path renames: ${res.renames.length}; rename collisions: ${res.collisions.length}`);
  L.push('');
  L.push('## Rules');
  for (const r of RULES) {
    const s = res.stats.get(r.id);
    L.push('');
    L.push(`### Rule ${r.id} (${r.scope}${PATH_RULE_IDS.has(r.id) ? ', also path rule' : ''}): ${r.description}`);
    L.push(`\`${r.pattern.source}\` → \`${r.replacement}\` | matches: ${s.matches}, files: ${s.files.size}`);
    for (const x of s.samples) L.push(`- ${x}`);
  }
  L.push('');
  L.push('## Changed files per top-level directory');
  const byDir = new Map();
  for (const c of res.changes) byDir.set(topDir(c.path), (byDir.get(topDir(c.path)) ?? 0) + 1);
  for (const [d, n] of [...byDir].sort((a, b) => b[1] - a[1])) L.push(`- ${d}: ${n}`);
  L.push('');
  L.push('## Path renames per top-level directory');
  const rdir = new Map();
  for (const r of res.renames) rdir.set(topDir(r.from), (rdir.get(topDir(r.from)) ?? 0) + 1);
  for (const [d, n] of [...rdir].sort((a, b) => b[1] - a[1])) L.push(`- ${d}: ${n}`);
  L.push('');
  L.push(`## Path renames (${res.renames.length})`);
  for (const r of res.renames) L.push(`- ${r.from} → ${r.to}`);
  if (res.collisions.length) {
    L.push('');
    L.push('## RENAME COLLISIONS');
    for (const c of res.collisions) L.push(`- ${c.from} → ${c.to}`);
  }
  L.push('');
  L.push('## Possible misses (lines still matching dude/DUDE/Dude after simulated rules)');
  for (const [cls, m] of [...res.misses].sort((a, b) => b[1].count - a[1].count)) {
    L.push(`- ${cls}: ${m.count} lines in ${m.files.size} files`);
  }
  const other = res.misses.get('other');
  if (other) {
    L.push('');
    L.push('### Samples: other (up to 40, one per file)');
    for (const s of other.samples) L.push(`- ${s}`);
  }
  L.push('');
  L.push('## Skipped (not on text allow-list) files containing "dude" (any case variant)');
  for (const [ext, e] of [...res.skippedBinary].sort((a, b) => b[1].withDude.length - a[1].withDude.length)) {
    if (e.withDude.length) L.push(`- .${ext}: ${e.withDude.length}/${e.files} e.g. ${e.withDude.slice(0, 3).join(', ')}`);
  }
  if (res.nonUtf8.length) {
    L.push('');
    L.push('## Text-extension files skipped (not valid UTF-8 round trip)');
    for (const p of res.nonUtf8) L.push(`- ${p}`);
  }
  return L.join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------------------------
export function selfTest() {
  const samples = [
    ['DUDE — Developer Utility Dashboard Engine', 'DUDE-DevTools — your everyday developer toolbox'],
    ['Developer Utility Dashboard Engine', 'Everyday developer toolbox'],
    ['/@dude\\/shared-types/', '/@dude-devtools\\/shared-types/'],
    ["import x from '@dude/persistence';", "import x from '@dude-devtools/persistence';"],
    ['https://github.com/arahman200165/DUDE/releases', 'https://github.com/arahman200165/DUDE-DevTools/releases'],
    ['https://arahman200165.github.io/DUDE/', 'https://arahman200165.github.io/DUDE/'],
    ['io.github.arahman200165.dude.preview', 'top.dudetools.preview'],
    ['appId: io.github.arahman200165.dude', 'appId: top.dudetools'],
    ['protocol dude-app://x', 'protocol dude-devtools-app://x'],
    ['dude:v1:settings', 'dude-devtools:v1:settings'],
    ['dude://open', 'dude-devtools://open'],
    ["const p = 'dude:';", "const p = 'dude-devtools:';"],
    ['web+dude:foo web+dude://x', 'web+dudedevtools:foo web+dudedevtools://x'],
    ['/^web\\+dude:\\/\\//', '/^web\\+dudedevtools:\\/\\//'],
    ['/^dude:\\/\\/dev/ /^web\\+dude:/i', '/^dude-devtools:\\/\\/dev/ /^web\\+dudedevtools:/i'],
    ['dude-hub', 'dude-devtools-hub'],
    ['dude-agent', 'dude-devtools-agent'],
    ['DudeHub.exe DudeHubModule', 'DudeDevToolsHub.exe DudeDevToolsHubModule'],
    ['DUDEHub DUDEDeviceAgent', 'DUDEDevToolsHub DUDEDevToolsDeviceAgent'],
    ['DudeShare DudeSaveSphereCapture', 'DudeDevToolsShare DudeDevToolsSaveSphereCapture'],
    ['expo/modules/dudehub expo.modules.dudeshare expo.modules.dudesavespherecapture', 'expo/modules/dudedevtoolshub expo.modules.dudedevtoolsshare expo.modules.dudedevtoolssavespherecapture'],
    ['dude-share dude-savesphere-capture dude-savesphere-mail dude-preview dude-collab-relay', 'dude-devtools-share dude-devtools-savesphere-capture dude-devtools-savesphere-mail dude-devtools-preview dude-devtools-collab-relay'],
    ['dude-device.db dude-mobile.db dude.db', 'dude-devtools-device.db dude-devtools-mobile.db dude-devtools.db'],
    ['dist/dude/browser', 'dist/dude-devtools/browser'],
    ["join(__dirname, '../dude/browser') join('dist', 'dude', 'browser')", "join(__dirname, '../dude-devtools/browser') join('dist', 'dude-devtools', 'browser')"],
    ["image: 'dude.exe' DUDE.exe", "image: 'dude-devtools.exe' DUDE-DevTools.exe"],
    ['DUDE-Setup-${version} DUDE Hub Software\\DUDE\\Installer', 'DUDE-DevTools-Setup-${version} DUDE-DevTools Hub Software\\DUDE-DevTools\\Installer'],
    ['DUDE_PRD DUDE_HUB_DATA_DIR DUDEBKUP /DUDE/ foo/DUDE', 'DUDE_PRD DUDE_HUB_DATA_DIR DUDEBKUP /DUDE/ foo/DUDE'],
  ];
  let failures = 0;
  for (const [input, expected] of samples) {
    const out1 = applyToText(input, 'apps/x/y.ts');
    const out2 = applyToText(out1, 'apps/x/y.ts');
    if (out1 !== expected) {
      failures++;
      console.error(`FAIL expectation: ${JSON.stringify(input)}\n  got      ${JSON.stringify(out1)}\n  expected ${JSON.stringify(expected)}`);
    }
    if (out2 !== out1) {
      failures++;
      console.error(`FAIL idempotency: ${JSON.stringify(out1)} -> ${JSON.stringify(out2)}`);
    }
  }
  // Whole-corpus second pass, plus per-rule idempotency (each rule re-run on its own output).
  const corpus = samples.map((s) => s[0]).join('\n');
  for (const r of RULES) {
    const once = corpus.replace(r.pattern, r.replacement);
    const twice = once.replace(r.pattern, r.replacement);
    if (once !== twice) {
      failures++;
      console.error(`FAIL rule ${r.id} re-matches its own output`);
    }
  }
  // Rule 21 + scope checks.
  const lock = '{\n  "name": "dude",\n  "packages": { "": { "name": "dude" }, "node_modules/@dude/web": {} }\n}\n';
  const lock1 = applyToText(lock, 'package-lock.json');
  if (!lock1.includes('"name": "dude-devtools"') || lock1.includes('"name": "dude"') || lock1 !== applyToText(lock1, 'package-lock.json') || !lock1.includes('@dude-devtools/web')) {
    failures++;
    console.error('FAIL rule 21 / lock');
  }
  if (applyToText('"name": "dude"', 'apps/web/package.json') !== '"name": "dude"') {
    failures++;
    console.error('FAIL rule 21 leaked outside root files');
  }
  if (applyToText('Welcome to DUDE', 'docs/x.md') !== 'Welcome to DUDE' || applyToText('Welcome to DUDE', 'apps/web/a.ts') !== 'Welcome to DUDE-DevTools') {
    failures++;
    console.error('FAIL rule 20 scope');
  }
  // CRLF/BOM preservation.
  const crlf = '\uFEFFDUDE\r\nDudeHub\r\n';
  if (applyToText(crlf, 'apps/a.ts') !== '\uFEFFDUDE-DevTools\r\nDudeDevToolsHub\r\n') {
    failures++;
    console.error('FAIL CRLF/BOM');
  }
  // Path examples.
  const pathCases = [
    ['apps/mobile/modules/dude-hub/index.ts', 'apps/mobile/modules/dude-devtools-hub/index.ts'],
    ['apps/mobile/modules/dude-hub/android/src/main/java/expo/modules/dudehub/DudeHubModule.kt', 'apps/mobile/modules/dude-devtools-hub/android/src/main/java/expo/modules/dudedevtoolshub/DudeDevToolsHubModule.kt'],
    ['build/hub-installer/dude-hub-setup.nsi', 'build/hub-installer/dude-devtools-hub-setup.nsi'],
    ['docs/DUDE_PRD.md', 'docs/DUDE_PRD.md'],
  ];
  for (const [a, b] of pathCases) {
    const got = renamePath(a);
    if (got !== b || renamePath(got) !== got) {
      failures++;
      console.error(`FAIL path: ${a} -> ${got} (expected ${b})`);
    }
  }
  if (applyToText('x DUDE', 'e2e/barcode-reader.spec.ts') !== 'x DUDE' || applyToText('x DUDE dude-hub', 'packages/tool-engine/src/tools/csr-generator-inspector/csr-logic.spec.ts') !== 'x DUDE dude-devtools-hub') {
    failures++;
    console.error('FAIL rule 20 skip-list');
  }
  if (!isExcluded('docs/delivery/PHASE32DX_PLAN.md') || !isExcluded('scripts/prd-audit/x.mjs') || isExcluded('docs/delivery/ROADMAP.md')) {
    failures++;
    console.error('FAIL exclusions');
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) {
    const f = selfTest();
    console.log(f === 0 ? 'rename-product self-test: PASS' : `rename-product self-test: FAIL (${f})`);
    process.exit(f === 0 ? 0 : 1);
  }
  const apply = argv.includes('--apply');
  const ri = argv.indexOf('--report');
  const reportPath = ri >= 0 ? argv[ri + 1] : DEFAULT_REPORT;

  const res = plan();
  if (res.collisions.length) {
    console.error(`ABORT: ${res.collisions.length} rename collisions (see report).`);
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, buildReport(res, apply ? 'APPLIED' : 'DRY RUN'));

  console.log(`rename-product (${apply ? 'APPLY' : 'dry run'}): ${res.tracked.length} tracked, ${res.scanned} text scanned, ${res.excludedCount} excluded`);
  console.log('rule  matches  files  description');
  for (const r of RULES) {
    const s = res.stats.get(r.id);
    console.log(`${r.id.padEnd(5)} ${String(s.matches).padStart(7)}  ${String(s.files.size).padStart(5)}  ${r.description}`);
  }
  const byDir = new Map();
  for (const c of res.changes) byDir.set(topDir(c.path), (byDir.get(topDir(c.path)) ?? 0) + 1);
  console.log(`files changed: ${res.changes.length}`);
  for (const [d, n] of [...byDir].sort((a, b) => b[1] - a[1])) console.log(`  ${d.padEnd(14)} ${n}`);
  console.log(`path renames: ${res.renames.length}`);
  console.log(`possible-miss lines: ${[...res.misses.values()].reduce((a, m) => a + m.count, 0)}`);
  console.log(`report: ${reportPath}`);

  if (!apply) return;
  if (res.collisions.length) process.exit(1);
  for (const c of res.changes) fs.writeFileSync(path.join(ROOT, c.path), c.after, 'utf8');
  for (const r of res.renames) {
    fs.mkdirSync(path.dirname(path.join(ROOT, r.to)), { recursive: true });
    execFileSync('git', ['mv', r.from, r.to], { cwd: ROOT });
  }
  console.log(`applied: ${res.changes.length} files edited, ${res.renames.length} renamed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
