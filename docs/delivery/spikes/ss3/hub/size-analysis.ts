// Run: node --no-warnings --experimental-transform-types --import ./register.mjs size-analysis.ts
// Where does the encoded Yjs state of a ~3 MiB Markdown document go? (proof 4c found 6.6 MB for a 3 MiB source)
import * as Y from 'yjs';
import { markdownToDoc } from './md-doc.ts';

const rnd = ((): (() => number) => { let s = 5; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; })();
const WORDS = 'alpha beta gamma delta epsilon zeta theta iota kappa lambda sigma omega note vault capture inbox render browser fetch archive reader merge update block id state ceiling'.split(' ');
function words(n: number, marks: number): string {
  const p: string[] = [];
  for (let i = 0; i < n; i++) { let w = WORDS[Math.floor(rnd() * WORDS.length)] as string; if (rnd() < marks) w = `**${w}**`; p.push(w); }
  return p.join(' ');
}
const counter = (): (() => string) => { let n = 0; return () => `i${(++n).toString(36)}`; };
const MiB = 1024 * 1024;
function row(label: string, md: string): void {
  const t = performance.now();
  const r = markdownToDoc(md, { makeId: counter(), blockIdSuffix: true });
  const ms = Math.round(performance.now() - t);
  const state = Y.encodeStateAsUpdate(r.doc).byteLength;
  const raw = Buffer.byteLength(md);
  console.log(JSON.stringify({ label, sourceBytes: raw, blocks: r.blocks, stateBytes: state, ratio: Math.round((state / raw) * 100) / 100, maxUpdate: Math.max(...r.updateSizes), updates: r.updateSizes.length, buildMs: ms }));
}

const perChar = Math.ceil((3 * MiB) / 6.4); // about 6.4 bytes per word
row('A one paragraph, plain, 3 MiB', words(perChar, 0));
row('B one paragraph, 13% bold words, 3 MiB', words(perChar, 0.13));
row('C 3 MiB in 600-word paragraphs, plain', Array.from({ length: Math.ceil(perChar / 600) }, () => words(600, 0)).join('\n\n'));
row('D 3 MiB in 600-word paragraphs, 13% bold', Array.from({ length: Math.ceil(perChar / 600) }, () => words(600, 0.13)).join('\n\n'));
row('E 3 MiB in 40-word paragraphs, plain', Array.from({ length: Math.ceil(perChar / 40) }, () => words(40, 0)).join('\n\n'));
row('F one code block, 3 MiB', `\`\`\`txt\n${words(perChar, 0)}\n\`\`\``);
row('G 3 MiB of emoji/CJK in 600-char paragraphs', Array.from({ length: 3000 }, () => '日本語😀'.repeat(150)).join('\n\n'));
