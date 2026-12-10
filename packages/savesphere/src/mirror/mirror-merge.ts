import type { Sha256Hex } from '../export/manifest.js';

/**
 * The incoming-change decision core of the Markdown mirror (32-SS3, Milestone 919, PD-195; Milestone 920 wires it to the watcher and the editor). Pure.
 *
 * Three texts: `lastWritten` (what the mirror last wrote to the file, the merge base), `doc` (the document's Markdown now) and `file` (what the file holds now). The decision is:
 *  - `unchanged`: file and document agree (the base is stale; the caller records `doc` as written);
 *  - `doc-only`: the file still equals the base, so only the document moved; nothing comes in (the next outgoing write catches the file up);
 *  - `file-only`: the document still equals the base, so the file's text is applied as is;
 *  - `merged`: both moved and no block was changed on both sides; `text` is the three-way merge;
 *  - `conflict`: a block was changed on both sides (or a change landed inside the other side's changed region). `mergeText3` would FUSE such overlapping edits (keeps both replacements side by
 *    side), so this check runs first and the engine writes a conflict copy instead of merging.
 *
 * The block check: each text is split into blocks (blank-line separated, never inside a fenced code or `$$` block) keyed by the block's trailing ` ^id` when it has one (the exporter writes one
 * on every text block) or by its text; the keys of the base are aligned with the keys of each side (LCS), which gives each side a list of hunks over the BASE's blocks. Two hunks collide when they
 * share a base block or one starts strictly inside the other. When both sides rewrote the very same single block, the check goes one level down to the words of that block: edits to different
 * words (far apart, or not touching) still merge. Equal changes on both sides are not a collision. Insertions at the same place never collide (the merge keeps both). Nothing is lost on a
 * `merged` result and nothing is overwritten on a `conflict`.
 *
 * `mergeText3` itself lives in `@dude-devtools/sync` (this package has no dependencies); the caller injects it as `mergeText`.
 */

export type MirrorMergeFn = (base: string, ours: string, theirs: string) => string;

export type MirrorMergeDecision =
  | { kind: 'unchanged' }
  | { kind: 'doc-only' }
  | { kind: 'file-only'; text: string }
  | { kind: 'merged'; text: string }
  | { kind: 'conflict'; /** Zero-based indexes of the base blocks changed on both sides. */ blocks: number[] };

export interface MirrorMergeInput {
  lastWritten: string;
  doc: string;
  file: string;
}

/** A BOM and CRLF removed, trailing blank lines reduced to one final newline (an editor that drops or adds the last newline is not an edit). Empty text stays empty. */
export function normalizeMirrorText(text: string): string {
  const t = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  const trimmed = t.replace(/\n+$/, '');
  return trimmed.length === 0 ? '' : `${trimmed}\n`;
}

// ---- blocks --------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Blank-line separated blocks, with a fenced code block (``` or ~~~) and a `$$` math block kept whole. */
export function splitMirrorBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { char: string; length: number } | null = null;
  let math = false;
  const flush = (): void => { if (current.length > 0) { blocks.push(current.join('\n')); current = []; } };
  for (const line of text.split('\n')) {
    if (fence !== null) {
      current.push(line);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (math) { current.push(line); if (/^ *\$\$ *$/.test(line)) math = false; continue; }
    if (line.trim() === '') { flush(); continue; }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open !== null) { fence = { char: open[1]![0]!, length: open[1]!.length }; current.push(line); continue; }
    if (/^ *\$\$ *$/.test(line)) { math = true; current.push(line); continue; }
    current.push(line);
  }
  flush();
  return blocks;
}

const ID_AT_LINE_END = /(?:^|[ \t])\^([A-Za-z0-9_-]{1,64})[ \t]*$/m;

/** The identity of a block across edits: its first trailing ` ^id`, else its normalized text. */
export function mirrorBlockKey(block: string): string {
  const m = ID_AT_LINE_END.exec(block);
  return m === null ? `t:${block.trim().replace(/\s+/g, ' ')}` : `i:${m[1]}`;
}

type Op = { k: 'keep'; a: number; b: number } | { k: 'del'; a: number } | { k: 'ins'; b: number };
const LCS_CELL_LIMIT = 4_000_000;

/** An edit script from `A` to `B` over comparable keys: shared prefix and suffix first, then an LCS table; past the cell limit the changed middle is one replacement. */
function align(A: readonly string[], B: readonly string[]): Op[] {
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length;
  let eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const ops: Op[] = [];
  for (let i = 0; i < s; i++) ops.push({ k: 'keep', a: i, b: i });
  const n = ea - s;
  const m = eb - s;
  if (n * m > LCS_CELL_LIMIT) {
    for (let i = s; i < ea; i++) ops.push({ k: 'del', a: i });
    for (let j = s; j < eb; j++) ops.push({ k: 'ins', b: j });
  } else if (n > 0 || m > 0) {
    const w = m + 1;
    const t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = A[s + i] === B[s + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[s + i] === B[s + j]) { ops.push({ k: 'keep', a: s + i, b: s + j }); i++; j++; }
      else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) { ops.push({ k: 'del', a: s + i }); i++; }
      else { ops.push({ k: 'ins', b: s + j }); j++; }
    }
    while (i < n) { ops.push({ k: 'del', a: s + i }); i++; }
    while (j < m) { ops.push({ k: 'ins', b: s + j }); j++; }
  }
  for (let i = 0; i < A.length - ea; i++) ops.push({ k: 'keep', a: ea + i, b: eb + i });
  return ops;
}

/** A change to the base: items `[start, end)` of the base are replaced by `replacement` (end === start is a pure insertion at `start`). */
interface Hunk { start: number; end: number; replacement: string[] }

/** The hunks that turn `base` into `side`, from an alignment of `keys`; a kept pair whose content differs is a one-item hunk. */
function hunksOf(base: readonly string[], side: readonly string[], baseKeys: readonly string[], sideKeys: readonly string[]): Hunk[] {
  const ops = align(baseKeys, sideKeys);
  const hunks: Hunk[] = [];
  let open: Hunk | null = null;
  const close = (): void => { if (open !== null) { hunks.push(open); open = null; } };
  let cursor = 0; // base index of the next base item
  for (const op of ops) {
    if (op.k === 'keep') {
      if (base[op.a] !== side[op.b]) { close(); hunks.push({ start: op.a, end: op.a + 1, replacement: [side[op.b]!] }); }
      else close();
      cursor = op.a + 1;
    } else if (op.k === 'del') {
      open ??= { start: op.a, end: op.a, replacement: [] };
      open.end = op.a + 1;
      cursor = op.a + 1;
    } else {
      open ??= { start: cursor, end: cursor, replacement: [] };
      open.replacement.push(side[op.b]!);
    }
  }
  close();
  return hunks;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Two hunks over the same base collide when they replace a shared item or one starts strictly inside the other's replaced range; identical changes and insertions at one place do not. */
function collide(a: Hunk, b: Hunk): boolean {
  if (a.start === b.start && a.end === b.end && sameList(a.replacement, b.replacement)) return false;
  const aEmpty = a.end === a.start;
  const bEmpty = b.end === b.start;
  if (aEmpty && bEmpty) return false;
  if (aEmpty) return a.start > b.start && a.start < b.end;
  if (bEmpty) return b.start > a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

// ---- inside one block --------------------------------------------------------------------------------------------------------------------------------------------

const tokens = (text: string): string[] => text.match(/\s+|[^\s]+/g) ?? [];

/** Whether two edits of one block's text, both made from `base`, touch the same words. */
function wordsCollide(base: string, ours: string, theirs: string): boolean {
  const b = tokens(base);
  const o = tokens(ours);
  const t = tokens(theirs);
  const ho = hunksOf(b, o, b, o);
  const ht = hunksOf(b, t, b, t);
  return ho.some((x) => ht.some((y) => collide(x, y)));
}

// ---- the decision ---------------------------------------------------------------------------------------------------------------------------------------------------

/** The base blocks changed on both sides, or an empty list when the edits can be merged. */
export function conflictingBlocks(lastWritten: string, doc: string, file: string): number[] {
  const base = splitMirrorBlocks(lastWritten);
  const ours = splitMirrorBlocks(doc);
  const theirs = splitMirrorBlocks(file);
  const baseKeys = base.map(mirrorBlockKey);
  const ho = hunksOf(base, ours, baseKeys, ours.map(mirrorBlockKey));
  const ht = hunksOf(base, theirs, baseKeys, theirs.map(mirrorBlockKey));
  const hit = new Set<number>();
  for (const x of ho) {
    for (const y of ht) {
      if (!collide(x, y)) continue;
      // both rewrote the very same single block: only a collision when the words they changed touch
      const single = x.end - x.start === 1 && y.end - y.start === 1 && x.start === y.start && x.replacement.length === 1 && y.replacement.length === 1;
      if (single && !wordsCollide(base[x.start]!, x.replacement[0]!, y.replacement[0]!)) continue;
      const lo = Math.min(x.start, y.start);
      for (let i = lo; i < Math.max(x.end, y.end, lo + 1); i++) hit.add(i);
    }
  }
  return [...hit].sort((a, b) => a - b);
}

/**
 * Decides what an external change to a mirror file means. `mergeText` is `mergeText3` of `@dude-devtools/sync`. Pass the BODIES (the front matter is handled by `mirror-frontmatter`); line endings, a BOM and the
 * final newline are normalized first, so an editor that saves CRLF is not an edit. The returned texts are normalized.
 */
export function decideMirrorMerge(input: MirrorMergeInput, mergeText: MirrorMergeFn): MirrorMergeDecision {
  const base = normalizeMirrorText(input.lastWritten);
  const doc = normalizeMirrorText(input.doc);
  const file = normalizeMirrorText(input.file);
  if (file === doc) return { kind: 'unchanged' };
  if (file === base) return { kind: 'doc-only' };
  if (doc === base) return { kind: 'file-only', text: file };
  const blocks = conflictingBlocks(base, doc, file);
  if (blocks.length > 0) return { kind: 'conflict', blocks };
  const text = normalizeMirrorText(mergeText(base, doc, file));
  if (text === doc) return { kind: 'doc-only' };
  if (text === file) return { kind: 'file-only', text };
  return { kind: 'merged', text };
}

// ---- echo suppression -------------------------------------------------------------------------------------------------------------------------------------------

const encoder = new TextEncoder();

/** The hash the engine records for a file it wrote: SHA-256 hex of the exact UTF-8 bytes of the text, line endings included (no normalization). */
export function mirrorContentHash(text: string, sha256Hex: Sha256Hex): string {
  return sha256Hex(encoder.encode(text));
}

/**
 * Remembers the hash of what the mirror last wrote to each path, so the watcher event that the write itself causes (Windows reports several per save) is recognized and dropped. An entry stays
 * until the path is written again, renamed or forgotten, so repeated events for one write are all echoes; a real edit has other bytes and is never an echo. A file edited back to exactly what
 * the mirror wrote is an echo too, which is right: it equals the base.
 */
export class MirrorEchoGuard {
  private readonly written = new Map<string, string>();

  /** Record that `hash` was just written to `path` (relative path, compared as given). */
  recordWrite(path: string, hash: string): void {
    this.written.set(path, hash);
  }

  /** Whether the bytes now on disk at `path` are exactly what the mirror last wrote there. */
  isEcho(path: string, hash: string): boolean {
    return this.written.get(path) === hash;
  }

  /** The hash recorded for `path`, if any (the engine keeps `lastWritten` text beside it). */
  lastHash(path: string): string | undefined {
    return this.written.get(path);
  }

  rename(from: string, to: string): void {
    const hash = this.written.get(from);
    if (hash === undefined) return;
    this.written.delete(from);
    this.written.set(to, hash);
  }

  forget(path: string): void {
    this.written.delete(path);
  }

  get size(): number {
    return this.written.size;
  }
}
