// CER / WER per engine and sample class.
//   node score.mjs [results/interactive]     -> prints markdown and writes <dir>/summary.md + summary.json
// Hypothesis text: ocr -> .text; ink analyzer -> .analyzer.text (lines joined by newline); ink recognizer -> .recognizer.text.
// Reference: corpus/**/<sample>.txt. All text is whitespace-collapsed. Two scores:
//   strict  = case and punctuation count;  loose = lower-cased, punctuation removed (what search/FTS indexing sees).
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, process.argv[2] || 'results/interactive');
const lev = (a, b) => {
  const n = a.length, m = b.length; if (!n) return m; if (!m) return n;
  let prev = Array.from({ length: m + 1 }, (_, i) => i);
  for (let i = 1; i <= n; i++) { const cur = [i]; for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[m];
};
const norm = s => s.replace(/\s+/g, ' ').trim();
const loose = s => norm(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' '));
// word recall: share of reference words (loose form) that appear in the hypothesis (multiset match, order ignored)
const recall = (rl, hl) => { const bag = new Map(); for (const w of hl.split(' ')) bag.set(w, (bag.get(w) || 0) + 1); let hit = 0; const rw = rl.split(' '); for (const w of rw) { if ((bag.get(w) || 0) > 0) { hit++; bag.set(w, bag.get(w) - 1); } } return hit / rw.length; };
const score = (ref, hyp) => {
  const r = norm(ref), h = norm(hyp), rl = loose(ref), hl = loose(hyp);
  return {
    cer: lev([...r], [...h]) / r.length, wer: lev(r.split(' '), h.split(' ')) / r.split(' ').length,
    cerLoose: lev([...rl], [...hl]) / rl.length, werLoose: lev(rl.split(' '), hl.split(' ')) / rl.split(' ').length,
    recall: recall(rl, hl),
    refChars: r.length, refWords: r.split(' ').length,
  };
};
const refFor = name => {
  for (const d of ['printed', 'photo', 'handwriting-img', 'strokes', 'strokes-png', 'samsung']) {
    const p = join(here, 'corpus', d, name + '.txt'); if (existsSync(p)) return readFileSync(p, 'utf8');
  }
  return null;
};
const classOf = n => n.startsWith('samsung') ? 'samsung synthetic: ' + n.split('-').slice(1, n.includes('filled-ruled') ? 3 : 2).join('-') : n.startsWith('printed') ? 'printed (300 DPI)' : n.startsWith('photo') ? 'photographed' : n.startsWith('lowres') ? 'low-res' : n.startsWith('hwimg') ? 'handwriting-font images (proxy)' : n.startsWith('strokepng') ? 'stroke sets rendered to PNG then OCR' : n.startsWith('stroke-futural') ? 'strokes: print (Hershey futural)' : 'strokes: cursive ('+n.split('-')[1]+')';
const rows = [];
for (const eng of readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
  for (const f of readdirSync(join(dir, eng)).filter(n => n.endsWith('.json'))) {
    const name = f.replace(/\.json$/, ''); const j = JSON.parse(readFileSync(join(dir, eng, f), 'utf8')); const ref = refFor(name);
    if (!ref) continue;
    const variants = eng === 'ocr' ? [['ocr', j.text, j.timingMs?.recognize]] : eng === 'ink-analyzer' ? [['ink-analyzer', j.analyzer?.text, j.analyzer?.analyzeMs]] : [['ink-recognizer', j.recognizer?.text, j.recognizer?.recognizeMs]];
    for (const [engine, hyp, ms] of variants) {
      if (hyp == null) { rows.push({ engine, name, cls: classOf(name), failed: true, wallMs: j.wallMedianMs }); continue; }
      rows.push({ engine, name, cls: classOf(name), ...score(ref, hyp), engineMs: ms, wallMs: j.wallMedianMs, hyp: norm(hyp) });
    }
  }
}
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const pct = v => (v * 100).toFixed(1) + '%';
let md = `### Per class (mean over samples)\n\n| Engine | Class | n | CER strict | WER strict | CER loose | WER loose | word recall | engine ms (mean) | process wall ms (median of reps, mean) |\n|---|---|---|---|---|---|---|---|---|---|\n`;
const keys = [...new Set(rows.map(r => r.engine + '|' + r.cls))].sort();
for (const k of keys) {
  const [engine, cls] = k.split('|'); const rs = rows.filter(r => r.engine === engine && r.cls === cls && !r.failed);
  const nf = rows.filter(r => r.engine === engine && r.cls === cls && r.failed).length;
  md += `| ${engine} | ${cls} | ${rs.length}${nf ? ` (+${nf} failed)` : ''} | ${pct(mean(rs.map(r => r.cer)))} | ${pct(mean(rs.map(r => r.wer)))} | ${pct(mean(rs.map(r => r.cerLoose)))} | ${pct(mean(rs.map(r => r.werLoose)))} | ${pct(mean(rs.map(r => r.recall)))} | ${mean(rs.map(r => r.engineMs ?? 0)).toFixed(0)} | ${mean(rs.map(r => r.wallMs ?? 0)).toFixed(0)} |\n`;
}
md += `\n### Per sample\n\n| Engine | Sample | CER strict | WER strict | CER loose | WER loose | engine ms | wall ms |\n|---|---|---|---|---|---|---|---|\n`;
for (const r of rows.sort((a, b) => (a.engine + a.name).localeCompare(b.engine + b.name))) md += r.failed ? `| ${r.engine} | ${r.name} | FAILED | | | | | ${r.wallMs} |\n` : `| ${r.engine} | ${r.name} | ${pct(r.cer)} | ${pct(r.wer)} | ${pct(r.cerLoose)} | ${pct(r.werLoose)} | ${(r.engineMs ?? 0).toFixed(0)} | ${r.wallMs} |\n`;
writeFileSync(join(dir, 'summary.md'), md); writeFileSync(join(dir, 'summary.json'), JSON.stringify(rows, null, 1));
console.log(md);
