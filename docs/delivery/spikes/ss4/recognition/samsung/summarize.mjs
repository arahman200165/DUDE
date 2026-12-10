// node samsung/summarize.mjs <results-dir> : per variant x face-group (realistic = scripts/cursive/futural, stress = scriptc) means from <dir>/summary.json (score.mjs output)
import { readFileSync } from 'node:fs';
const rows = JSON.parse(readFileSync(`${process.argv[2]}/summary.json`, 'utf8')).filter((r) => r.name.startsWith('samsung') && !r.failed);
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1); const pct = (v) => (v * 100).toFixed(1) + '%';
const groups = {}; for (const r of rows) { const variant = /^samsung-(filled-ruled|filled|stroked)-/.exec(r.name)[1]; const face = r.name.replace(/^samsung-(filled-ruled|filled|stroked)-/, '').split('-')[0]; const g = face === 'scriptc' ? 'stress (scriptc)' : 'realistic (scripts, cursive, futural)'; (groups[`${variant} | ${g}`] ??= []).push(r); }
console.log('| variant | faces | n | CER strict | WER strict | CER loose | word recall |\n|---|---|---|---|---|---|---|');
for (const [k, rs] of Object.entries(groups).sort()) console.log(`| ${k} | ${rs.length} | ${pct(mean(rs.map((r) => r.cer)))} | ${pct(mean(rs.map((r) => r.wer)))} | ${pct(mean(rs.map((r) => r.cerLoose)))} | ${pct(mean(rs.map((r) => r.recall)))} |`);
