// Regenerates the tool count and tool table from the distributed
// packages/tool-registry/src/tools/<id>/<id>.manifest.ts files (PD-213):
// - docs/TOOLS.md: the long tool table, between <!-- tools-table:start --> and <!-- tools-table:end -->.
//   (The capability matrix in the same file is written by scripts/generate-security-doc.mjs.)
// - README.md: a short count and per-category summary between <!-- tools-summary:start --> and
//   <!-- tools-summary:end -->, plus the inline <!--tools-count-->...<!--/tools-count--> value in the
//   comparison table.
// The output is deterministic (no timestamps), so `npm run check:generated` can compare it.
//
// Usage: node scripts/generate-readme-tools.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifests } from './tool-manifests.mjs';
import { isInScope } from './generate-seo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const README_PATH = path.join(ROOT, 'README.md');
const TOOLS_DOC_PATH = path.join(ROOT, 'docs/TOOLS.md');
const BASE_URL = 'https://dudetools.top';

// Mirrors packages/shared-types/src/shared/models/tool-category.model.ts's CATEGORY_METADATA order/labels.
// Categories are a closed, rarely-changed 8-value set (root AGENTS.md) — if that file ever
// gains/renames a category, update this alongside it.
const CATEGORY_LABELS = {
  data: 'Data',
  text: 'Text',
  encoding: 'Encoding',
  security: 'Security',
  'date-time': 'Date & Time',
  web: 'Web',
  developer: 'Developer',
  documents: 'Documents',
};
const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS);

const tools = readManifests().map(({ metadata }) => metadata);

const grouped = new Map(CATEGORY_ORDER.map((category) => [category, []]));
for (const tool of tools) {
  if (!grouped.has(tool.category)) throw new Error(`Tool "${tool.id}" has unknown category "${tool.category}"`);
  grouped.get(tool.category).push(tool);
}
for (const list of grouped.values()) list.sort((a, b) => a.id.localeCompare(b.id));

const webCount = tools.filter(isInScope).length;
const desktopOnlyCount = tools.length - webCount;

const tableRows = CATEGORY_ORDER.flatMap((category) =>
  grouped.get(category).map(
    (tool) => `| [${tool.title}](${BASE_URL}${tool.route}) | ${CATEGORY_LABELS[category]} | ${tool.description} |`,
  ),
);

const toolsTable = [
  `${tools.length} tools ship today, each self-registered in [\`tool-definitions.ts\`](../apps/web/src/app/core/registry/tool-definitions.ts) — nothing about the shell knows any tool by name.`,
  '',
  '| Tool | Category | What it does |',
  '| --- | --- | --- |',
  ...tableRows,
].join('\n');

const categoryRows = CATEGORY_ORDER.map(
  (category) => `| [${CATEGORY_LABELS[category]}](${BASE_URL}/tools/category/${category}/) | ${grouped.get(category).length} |`,
);
const toolsSummary = [
  `**${tools.length} tools ship today**: ${webCount} run in any modern browser and the other ${desktopOnlyCount} are desktop-only (they need the Windows app). The full list, with what each tool does, is in [docs/TOOLS.md](docs/TOOLS.md).`,
  '',
  '| Category | Tools |',
  '| --- | ---: |',
  ...categoryRows,
].join('\n');

const toolsCount = `${tools.length} (${webCount} in the browser)`;

// Defensively normalize CRLF -> LF on read (a Windows checkout may have autocrlf-converted these
// files), the same normalization tool-count.spec.ts already applies -- but never assume it, since
// the committed blob itself is LF (git normalizes on commit) and a Linux CI checkout gives LF as-is.
function readLf(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function replaceBlock(text, name, content, label) {
  const pattern = new RegExp(`(<!-- ${name}:start -->\\n)[\\s\\S]*?(\\n<!-- ${name}:end -->)`);
  if (!pattern.test(text)) throw new Error(`${label} is missing the <!-- ${name}:start/end --> block`);
  return text.replace(pattern, (_match, start, end) => `${start}${content}${end}`);
}

function replaceInline(text, name, content, label) {
  const pattern = new RegExp(`(<!--${name}-->)[^\\n]*?(<!--/${name}-->)`);
  if (!pattern.test(text)) throw new Error(`${label} is missing the <!--${name}-->...<!--/${name}--> value`);
  return text.replace(pattern, (_match, start, end) => `${start}${content}${end}`);
}

let readme = readLf(README_PATH);
readme = replaceBlock(readme, 'tools-summary', toolsSummary, 'README.md');
readme = replaceInline(readme, 'tools-count', toolsCount, 'README.md');

let toolsDoc = readLf(TOOLS_DOC_PATH);
toolsDoc = replaceBlock(toolsDoc, 'tools-table', toolsTable, 'docs/TOOLS.md');

// Plain `\n` on write -- forcing `\r\n` made every line differ from the LF-stored blob on a
// Linux CI runner (no autocrlf conversion there), failing the "up to date" staleness check even
// when the content itself hadn't changed at all.
writeFileSync(README_PATH, readme, 'utf8');
writeFileSync(TOOLS_DOC_PATH, toolsDoc, 'utf8');
console.log(
  `Regenerated README.md's tool summary (${tools.length} tools, ${webCount} in the browser) and docs/TOOLS.md's Tools table (${tableRows.length} rows).`,
);
