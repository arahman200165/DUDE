/** English text -> handwriting strokes using the Hershey cursive single-stroke font plus the pen simulator. */
import { readFileSync } from 'node:fs';
import { Rng } from './rng.ts';
import { DEFAULT_STYLE, simulateDot, simulateStroke, type Vec, type WriterStyle } from './pen-sim.ts';
import type { InkPoint } from './types.ts';

interface Glyph {
  polylines: Vec[][];
  minX: number;
  maxX: number;
}
interface FontFile {
  firstChar: number;
  chars: { d: string; o: number }[];
}

let glyphCache: Map<string, Glyph> | undefined;
function loadFont(): Map<string, Glyph> {
  if (glyphCache) return glyphCache;
  const font = JSON.parse(readFileSync(new URL('../font/hershey-cursive.json', import.meta.url), 'utf8')) as FontFile;
  glyphCache = new Map();
  font.chars.forEach((c, i) => {
    const ch = String.fromCharCode(font.firstChar + i);
    const polylines: Vec[][] = [];
    let cur: Vec[] = [];
    // "M x,y L x,y x,y M x,y L ..."
    const tokens = c.d.match(/[ML]|-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?/g) ?? [];
    for (const tk of tokens) {
      if (tk === 'M') {
        if (cur.length) polylines.push(cur);
        cur = [];
      } else if (tk !== 'L') {
        const [x, y] = tk.split(',').map(Number);
        cur.push([x!, y!]);
      }
    }
    if (cur.length) polylines.push(cur);
    const xs = polylines.flat().map((p) => p[0]);
    glyphCache!.set(ch, { polylines, minX: Math.min(0, ...xs), maxX: Math.max(5, ...xs) });
  });
  return glyphCache;
}

const WORDS =
  'the of and to in is you that it he was for on are as with his they at be this from I have or by one had not but what all were when we there can an your which their said if do will each about how up out them then she many some so these would other into has more her two like him see time could no make than first been its who now people my made over did down only way find use may water long little very after words called just where most know get through back much before go good new write our me man too any day same right look think also around another came come work three word must because does part even place well such here take why things help put years different away again off went old number great tell men say small every found still between name should home big give air line set own under read last never us left end along while might next sound below saw something thought both few those always looked show large often together asked house world going want school important until form food keep children feet land side without boy once animals life enough took sometimes four head above kind began almost live page got earth need far hand high year mother light country father let night picture being study second soon story since white ever paper hard near sentence better best across during today however sure knew try told young sun thing whole hear example heard several change answer room sea against top turned learn point city play toward five using himself usually'.split(
    ' ',
  );

export function randomText(rng: Rng, chars: number): string {
  let out = '';
  let sentenceStart = true;
  let sentenceLen = 0;
  while (out.length < chars) {
    let w = rng.pick(WORDS);
    if (sentenceStart) w = w[0]!.toUpperCase() + w.slice(1);
    out += w;
    sentenceLen++;
    sentenceStart = false;
    if (sentenceLen >= rng.int(6, 14)) {
      out += rng.next() < 0.12 ? '? ' : '. ';
      sentenceStart = true;
      sentenceLen = 0;
    } else {
      out += rng.next() < 0.08 ? ', ' : ' ';
    }
  }
  return out.slice(0, chars);
}

export interface PageLayout {
  width: number;
  height: number;
  marginLeft: number;
  marginRight: number;
  marginTop: number;
  lineHeight: number;
  /** Hershey units -> px. 1.0 gives a ~21 px cap height. */
  scale: number;
  lines: number;
}

export const A4_DENSE: PageLayout = { width: 794, height: 1123, marginLeft: 56, marginRight: 40, marginTop: 56, lineHeight: 41, scale: 1.0, lines: 25 };

export interface WrittenStroke {
  points: InkPoint[];
  /** ms since the start of the page session at which this stroke starts. */
  startTime: number;
}

const BASELINE = 22;

/**
 * Write `text` onto a page and return strokes (one per pen-down segment of each glyph, as a writer lifting the pen
 * between letters would). The session clock runs on across lines.
 */
export function writePage(text: string, layout: PageLayout, rng: Rng, style: WriterStyle = DEFAULT_STYLE, clock0 = 0): { strokes: WrittenStroke[]; clock: number; linesWritten: number } {
  const font = loadFont();
  const strokes: WrittenStroke[] = [];
  let clock = clock0;
  const lineWidth = layout.width - layout.marginLeft - layout.marginRight;
  const words = text.split(' ');
  let line = 0;
  let x = 0;
  let baselineDrift = 0;
  const lineY = (l: number) => layout.marginTop + l * layout.lineHeight + (layout.lineHeight - 22 * layout.scale) / 2 + 22 * layout.scale;
  const slant = rng.range(-0.06, 0.12); // shear
  for (const word of words) {
    if (word === '') continue;
    // width of word
    let w = 0;
    for (const ch of word) {
      const g = font.get(ch);
      w += g ? (g.maxX - g.minX + 2.5) * layout.scale : 9 * layout.scale;
    }
    if (x + w > lineWidth && x > 0) {
      line++;
      x = 0;
      clock += rng.range(250, 700);
      if (line >= layout.lines) break;
    }
    baselineDrift = baselineDrift * 0.6 + rng.gauss() * 0.8;
    const wordScale = layout.scale * rng.range(0.94, 1.06);
    clock += rng.range(60, 180); // pause between words
    for (const ch of word) {
      const g = font.get(ch);
      if (!g) {
        x += 9 * layout.scale;
        continue;
      }
      const ox = layout.marginLeft + x - g.minX * wordScale;
      const oy = lineY(line) + baselineDrift - BASELINE * wordScale;
      const jx = rng.gauss() * 0.5;
      const jy = rng.gauss() * 0.6;
      for (const pl of g.polylines) {
        const ctrl: Vec[] = pl.map(([px, py]) => {
          const gy = py * wordScale;
          return [ox + px * wordScale + (BASELINE * wordScale - gy) * slant + jx, oy + gy + jy] as Vec;
        });
        let pts: InkPoint[];
        const len = pl.length;
        const isDot = len <= 5 && pl.every((p) => Math.hypot(p[0] - pl[0]![0], p[1] - pl[0]![1]) < 2.5);
        if (isDot) pts = simulateDot(ctrl[0]!, style, rng);
        else pts = simulateStroke(ctrl, style, rng, { smooth: true, pressureScale: rng.range(0.85, 1.15) });
        clock += rng.range(15, 70);
        strokes.push({ points: pts, startTime: Math.round(clock) });
        clock += pts[pts.length - 1]!.t;
      }
      x += (g.maxX - g.minX + 2.5) * wordScale;
    }
    x += 9 * layout.scale * rng.range(0.9, 1.2);
  }
  return { strokes, clock, linesWritten: Math.min(line + 1, layout.lines) };
}
