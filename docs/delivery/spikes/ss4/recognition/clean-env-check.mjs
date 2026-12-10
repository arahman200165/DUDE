// NOT the service-account proof. A partial, non-elevated stand-in: run the helper with the allowlisted-environment style the Hub
// uses for worker children (only SystemRoot/windir/TEMP/TMP, no USERNAME/USERPROFILE/APPDATA/PATH), no console window,
// stdin closed, cwd = a scratch dir. It is still the interactive user's logon session (Session 1, user profile loaded).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const exe = resolve(here, 'build/recognizer-spike.exe');
const scratch = mkdtempSync(join(tmpdir(), 'dude-rec-'));
const env = { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, TEMP: scratch, TMP: scratch };
const runs = [['info'], ['ocr', 'corpus/printed/printed-arial-11pt.png'], ['ocr', 'corpus/photo/photo-a-mild.jpg'],
  ['ink', 'corpus/strokes/stroke-scripts-sentence.json', '--mode', 'analyzer'], ['ink', 'corpus/strokes/stroke-scripts-sentence.json', '--mode', 'recognizer'],
  ['ink', 'corpus/strokes/stroke-futural-multiline.json', '--mode', 'analyzer'], ['ink', 'corpus/strokes/stroke-futural-multiline.json', '--mode', 'recognizer']];
const out = [];
for (const r of runs) {
  const args = r.map((a, i) => i === 1 && !a.startsWith('--') && a.includes('/') ? resolve(here, a) : a);
  const t = Date.now();
  const p = spawnSync(exe, args, { env, cwd: scratch, windowsHide: true, input: '', encoding: 'utf8', timeout: 60000 });
  let j = null; try { j = JSON.parse(p.stdout); } catch {}
  const text = j?.text ?? j?.analyzer?.text ?? j?.recognizer?.text ?? null;
  out.push({ cmd: r.join(' '), exit: p.status, ok: !!j?.ok, ms: Date.now() - t, text: text && text.replace(/\s+/g, ' ').slice(0, 70) });
}
console.table(out);
writeFileSync(join(here, 'results/clean-env.json'), JSON.stringify({ env: Object.keys(env), scratch, out }, null, 1));
