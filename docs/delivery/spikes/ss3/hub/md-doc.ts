/**
 * SPIKE (32-SS3, proof 4): Markdown -> intermediate representation (IR) -> Y.Doc in the SaveSphere editor schema, and Y.Doc -> IR.
 *
 * Parser: markdown-it 15.0.3 (already a dependency of `@dude/tool-engine`, so it is in the lockfile). The IR is deliberately small and plain
 * so the same shape can be read back from a live Y.Doc and compared block by block (md-apply.ts).
 * Node and mark names, attribute names and the block-ID rule are the real ones (`packages/savesphere-doc/src/doc.ts`, the Tiptap
 * extension set of `packages/savesphere-editor`); the dialect is the one the real exporter writes (`packages/savesphere-doc/src/markdown.ts`).
 */
import * as Y from 'yjs';
import MarkdownIt from 'markdown-it';
import { parseWikilinks } from '../../../../../packages/savesphere/src/wikilink.ts';
import { isBlockId } from '../../../../../packages/savesphere/src/ids.ts';
import { BLOCK_ID_ATTR, BLOCK_ID_NODE_NAMES, CONTENT_FIELD } from '../../../../../packages/savesphere-doc/src/doc.ts';

// ---- IR ---------------------------------------------------------------------------------------------------------------------------------------------------
export interface Marks { bold?: true; italic?: true; strike?: true; code?: true; underline?: true; link?: string }
export type WikilinkAttrs = { targetText?: string; targetItemId?: string; blockId?: string; label?: string };
export type Inline = { t: 'text'; s: string; m: Marks } | { t: 'hardBreak' } | { t: 'wikilink'; a: WikilinkAttrs };
export interface Block {
  type: string;
  attrs: Record<string, string | number | boolean>;
  id?: string;
  inline?: Inline[];
  children?: Block[];
}
export const TEXT_LEAF = new Set(['paragraph', 'heading', 'codeBlock', 'mathBlock']);
const MARK_ORDER: Array<keyof Omit<Marks, 'link'>> = ['bold', 'italic', 'strike', 'underline', 'code'];

export type IdFactory = () => string;
export interface ParseOptions {
  /** Read a trailing ` ^blockId` (exporter dialect) as the block's ID. Off for plain clipboard text. */
  blockIdSuffix?: boolean;
}
export interface FrontMatter { raw: string | null; body: string; bodyLineOffset: number }

// ---- front matter -----------------------------------------------------------------------------------------------------------------------------------------
export function splitFrontMatter(markdown: string): FrontMatter {
  const text = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (m === null) return { raw: null, body: text, bodyLineOffset: 0 };
  return { raw: m[1] as string, body: text.slice(m[0].length), bodyLineOffset: m[0].split('\n').length - 1 };
}

// ---- markdown-it with the dialect additions ------------------------------------------------------------------------------------------------------
function createParser(): MarkdownIt {
  const md = new MarkdownIt('default', { html: false, linkify: false, breaks: false });
  md.core.ruler.disable('text_join'); // keep `text_special` (escapes) apart from plain `text`: a task marker is only a marker when it was not escaped
  // [[wikilinks]]: the same parser the Hub and the exporter use, run on the current line only
  md.inline.ruler.before('link', 'wikilink', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x5b || state.src.charCodeAt(state.pos + 1) !== 0x5b) return false;
    const nl = state.src.indexOf('\n', state.pos);
    const line = state.src.slice(state.pos, nl === -1 || nl > state.posMax ? state.posMax : nl);
    const first = parseWikilinks(line)[0];
    if (first === undefined || first.start !== 0) return false;
    if (!silent) {
      const token = state.push('wikilink', '', 0);
      token.meta = { targetText: first.title, ...(first.blockId !== undefined ? { blockId: first.blockId } : {}), ...(first.label !== undefined ? { label: first.label } : {}) };
    }
    state.pos += first.end;
    return true;
  });
  // $$ ... $$ math blocks (the exporter's mathBlock form)
  md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
    let pos = state.bMarks[startLine]! + state.tShift[startLine]!;
    const max = state.eMarks[startLine]!;
    if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
    if (state.src.slice(pos, max).trim() !== '$$') return false;
    let next = startLine + 1;
    let found = false;
    for (; next < endLine; next++) {
      pos = state.bMarks[next]! + state.tShift[next]!;
      if (state.src.slice(pos, state.eMarks[next]!).trim() === '$$') { found = true; break; }
    }
    if (!found) return false;
    if (silent) return true;
    const token = state.push('math_block', 'div', 0);
    token.content = state.getLines(startLine + 1, next, state.tShift[startLine]!, true).replace(/\n$/, '');
    token.map = [startLine, next + 1];
    state.line = next + 1;
    return true;
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  return md;
}
const parser = createParser();

// ---- tokens -> IR -------------------------------------------------------------------------------------------------------------------------------------------
type Token = ReturnType<MarkdownIt['parse']>[number];
const plainStart = new WeakMap<Block, { checked: boolean; length: number } | null>();

function safeHref(href: string): string | undefined {
  const t = href.replace(/[\u0000- \u007f-\u009f]+/g, '');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(t);
  if (m === null) return href.length > 0 ? href : undefined; // relative, #anchor
  return ['http', 'https', 'mailto', 'tel'].includes((m[1] as string).toLowerCase()) ? href : undefined;
}

function normalizeMarks(m: Marks): Marks {
  if (m.code === true) return { code: true }; // the editor's code mark excludes every other mark
  const out: Marks = {};
  for (const k of MARK_ORDER) if (m[k] === true) out[k] = true;
  if (m.link !== undefined) out.link = m.link;
  return out;
}

export function normalizeInline(inline: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const run of inline) {
    if (run.t === 'text') {
      if (run.s.length === 0) continue;
      const m = normalizeMarks(run.m);
      const last = out[out.length - 1];
      if (last?.t === 'text' && JSON.stringify(last.m) === JSON.stringify(m)) last.s += run.s;
      else out.push({ t: 'text', s: run.s, m });
    } else out.push(run);
  }
  return out;
}

function inlineFrom(children: Token[] | null): { inline: Inline[]; plain: { checked: boolean; length: number } | null } {
  const out: Inline[] = [];
  const marks: Marks = {};
  let bold = 0, italic = 0, strike = 0;
  const links: string[] = [];
  const cur = (): Marks => ({ ...(bold > 0 ? { bold: true as const } : {}), ...(italic > 0 ? { italic: true as const } : {}), ...(strike > 0 ? { strike: true as const } : {}), ...(links.length > 0 && links[links.length - 1] !== '' ? { link: links[links.length - 1] as string } : {}) });
  void marks;
  let plain: { checked: boolean; length: number } | null = null;
  let index = 0;
  for (const t of children ?? []) {
    if (t.type === 'text' || t.type === 'text_special') {
      if (index === 0 && t.type === 'text') {
        const m = /^\[([ xX])\](?:[ \t]+|$)/.exec(t.content);
        if (m !== null) plain = { checked: m[1] !== ' ', length: m[0].length };
      }
      out.push({ t: 'text', s: t.content, m: cur() });
    } else if (t.type === 'softbreak') out.push({ t: 'text', s: ' ', m: cur() });
    else if (t.type === 'hardbreak') out.push({ t: 'hardBreak' });
    else if (t.type === 'code_inline') out.push({ t: 'text', s: t.content, m: { ...cur(), code: true } });
    else if (t.type === 'em_open') italic++;
    else if (t.type === 'em_close') italic--;
    else if (t.type === 'strong_open') bold++;
    else if (t.type === 'strong_close') bold--;
    else if (t.type === 's_open') strike++;
    else if (t.type === 's_close') strike--;
    else if (t.type === 'link_open') links.push(safeHref(t.attrGet('href') ?? '') ?? '');
    else if (t.type === 'link_close') links.pop();
    else if (t.type === 'image') {
      // The editor schema has NO image node (images and files are blobs, PD-161/PD-167): an image becomes its alt text as a link to the source.
      const href = safeHref(t.attrGet('src') ?? '');
      const alt = t.content.length > 0 ? t.content : 'image';
      out.push({ t: 'text', s: alt, m: { ...cur(), ...(href !== undefined ? { link: href } : {}) } });
    } else if (t.type === 'wikilink') out.push({ t: 'wikilink', a: t.meta as WikilinkAttrs });
    else if (t.type === 'html_inline') out.push({ t: 'text', s: t.content, m: cur() });
    index++;
  }
  return { inline: out, plain };
}

function leaf(type: string, attrs: Block['attrs'], tokens: Token[], i: number, opts: ParseOptions): { block: Block; next: number } {
  const { inline, plain } = inlineFrom(tokens[i + 1]!.children);
  const block: Block = { type, attrs, inline };
  plainStart.set(block, plain);
  if (opts.blockIdSuffix !== false) extractSuffixId(block);
  return { block, next: i + 3 };
}

/** ` ^blockId` at the end of the last text run (exporter dialect). */
function extractSuffixId(block: Block): void {
  const runs = block.inline!;
  const last = runs[runs.length - 1];
  if (last?.t !== 'text') return;
  const m = /(?:^|\s)\^([A-Za-z0-9_-]+)$/.exec(last.s);
  if (m === null || !isBlockId(m[1])) return;
  block.id = m[1];
  last.s = last.s.slice(0, last.s.length - m[0].length) + (m[0].startsWith(' ') || m[0].startsWith('\t') ? '' : '');
  // the exporter writes the suffix after one space; the stripped space is part of the suffix
}

function blocksFrom(tokens: Token[], c: { i: number }, until: string | null, opts: ParseOptions): Block[] {
  const out: Block[] = [];
  while (c.i < tokens.length) {
    const t = tokens[c.i]!;
    if (until !== null && t.type === until) break;
    switch (t.type) {
      case 'heading_open': { const r = leaf('heading', { level: Number(t.tag.slice(1)) }, tokens, c.i, opts); out.push(r.block); c.i = r.next; break; }
      case 'paragraph_open': { const r = leaf('paragraph', {}, tokens, c.i, opts); out.push(r.block); c.i = r.next; break; }
      case 'blockquote_open': { c.i++; const children = blocksFrom(tokens, c, 'blockquote_close', opts); c.i++; out.push({ type: 'blockquote', attrs: {}, children: children.length > 0 ? children : [{ type: 'paragraph', attrs: {}, inline: [] }] }); break; }
      case 'bullet_list_open': case 'ordered_list_open': {
        const ordered = t.type === 'ordered_list_open';
        const start = Number(t.attrGet('start') ?? 1);
        c.i++;
        const items: Block[][] = [];
        while (tokens[c.i]!.type === 'list_item_open') { c.i++; items.push(blocksFrom(tokens, c, 'list_item_close', opts)); c.i++; }
        c.i++; // list close
        out.push(listBlock(ordered, start, items));
        break;
      }
      case 'fence': { const lang = (t.info ?? '').trim().split(/\s+/)[0] ?? ''; out.push({ type: 'codeBlock', attrs: lang !== '' ? { language: lang } : {}, inline: [{ t: 'text', s: t.content.replace(/\n$/, ''), m: {} }] }); c.i++; break; }
      case 'code_block': out.push({ type: 'codeBlock', attrs: {}, inline: [{ t: 'text', s: t.content.replace(/\n$/, ''), m: {} }] }); c.i++; break;
      case 'math_block': out.push({ type: 'mathBlock', attrs: {}, inline: [{ t: 'text', s: t.content, m: {} }] }); c.i++; break;
      case 'hr': out.push({ type: 'horizontalRule', attrs: {} }); c.i++; break;
      case 'table_open': {
        c.i++;
        const rows: Block[] = [];
        let header = true;
        while (tokens[c.i]!.type !== 'table_close') {
          const tt = tokens[c.i]!;
          if (tt.type === 'thead_open') header = true;
          else if (tt.type === 'tbody_open') header = false;
          else if (tt.type === 'tr_open') {
            const cells: Block[] = [];
            c.i++;
            while (tokens[c.i]!.type !== 'tr_close') {
              const ct = tokens[c.i]!;
              if (ct.type === 'th_open' || ct.type === 'td_open') {
                const { inline } = inlineFrom(tokens[c.i + 1]!.children);
                cells.push({ type: header ? 'tableHeader' : 'tableCell', attrs: {}, children: [{ type: 'paragraph', attrs: {}, inline }] });
                c.i += 3;
              } else c.i++;
            }
            rows.push({ type: 'tableRow', attrs: {}, children: cells });
          }
          c.i++;
        }
        c.i++;
        out.push({ type: 'table', attrs: {}, children: rows });
        break;
      }
      default: c.i++;
    }
  }
  return finalizeBlocks(out);
}

function listBlock(ordered: boolean, start: number, items: Block[][]): Block {
  const marker = items.map((children) => (children[0]?.type === 'paragraph' ? plainStart.get(children[0]) ?? null : null));
  const allTasks = !ordered && items.length > 0 && marker.every((m) => m !== null);
  const children = items.map((blocks, k) => {
    const kids = blocks.length > 0 ? blocks : [{ type: 'paragraph', attrs: {}, inline: [] } as Block];
    if (allTasks) {
      const first = kids[0]!;
      const run = first.inline![0];
      if (run?.t === 'text') run.s = run.s.slice((marker[k] as { length: number }).length);
      return { type: 'taskItem', attrs: { checked: (marker[k] as { checked: boolean }).checked }, children: kids } as Block;
    }
    // a list item must start with a paragraph in the editor schema
    return { type: 'listItem', attrs: {}, children: kids[0]!.type === 'paragraph' ? kids : [{ type: 'paragraph', attrs: {}, inline: [] }, ...kids] } as Block;
  });
  if (allTasks) return { type: 'taskList', attrs: {}, children };
  return { type: ordered ? 'orderedList' : 'bulletList', attrs: ordered && start !== 1 ? { start } : {}, children };
}

/** `^id` on the line after a code or math block belongs to that block (exporter dialect). */
function finalizeBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (b.type === 'paragraph' && b.id !== undefined && b.inline!.every((r) => r.t === 'text' && r.s === '') && prev !== undefined && (prev.type === 'codeBlock' || prev.type === 'mathBlock') && prev.id === undefined) { prev.id = b.id; continue; }
    out.push(b);
  }
  return out;
}

export function markdownToIR(markdown: string, opts: ParseOptions = {}): { blocks: Block[]; frontMatter: string | null } {
  const fm = splitFrontMatter(markdown);
  const tokens = parser.parse(fm.body, {});
  const blocks = blocksFrom(tokens, { i: 0 }, null, opts);
  canonicalize(blocks);
  return { blocks, frontMatter: fm.raw };
}

function canonicalize(blocks: Block[]): void {
  for (const b of blocks) {
    if (b.inline !== undefined) b.inline = b.type === 'codeBlock' || b.type === 'mathBlock' ? b.inline.filter((r) => !(r.t === 'text' && r.s === '')) : normalizeInline(b.inline);
    if (b.children !== undefined) canonicalize(b.children);
  }
}

// ---- IR helpers -----------------------------------------------------------------------------------------------------------------------------------------------
export function stripIds(b: Block): unknown {
  return { type: b.type, attrs: b.attrs, inline: b.inline, children: b.children?.map(stripIds) };
}
export const keyOf = (b: Block): string => JSON.stringify(stripIds(b));
export const isInvisible = (b: Block): boolean => b.type === 'paragraph' && (b.inline ?? []).length === 0;

export function ensureIds(blocks: Block[], used: Set<string>, makeId: IdFactory): void {
  const visit = (b: Block): void => {
    if (BLOCK_ID_NODE_NAMES.includes(b.type)) {
      if (b.id === undefined || used.has(b.id)) { let id = makeId(); while (used.has(id)) id = makeId(); b.id = id; }
      used.add(b.id);
    }
    b.children?.forEach(visit);
  };
  blocks.forEach(visit);
}

// ---- IR -> Y --------------------------------------------------------------------------------------------------------------------------------------------------
const markAttrs = (m: Marks): Record<string, unknown> => ({
  ...(m.bold === true ? { bold: {} } : {}), ...(m.italic === true ? { italic: {} } : {}), ...(m.strike === true ? { strike: {} } : {}),
  ...(m.underline === true ? { underline: {} } : {}), ...(m.code === true ? { code: {} } : {}), ...(m.link !== undefined ? { link: { href: m.link } } : {}),
});

/** An element for `b` WITHOUT children (a shell), so a big block can be filled in chunks. */
export function shellOf(b: Block): Y.XmlElement {
  const el = new Y.XmlElement(b.type);
  for (const [k, v] of Object.entries(b.attrs)) el.setAttribute(k, v as string);
  if (b.id !== undefined) el.setAttribute(BLOCK_ID_ATTR, b.id);
  return el;
}

export function inlineNodes(inline: Inline[]): Array<Y.XmlText | Y.XmlElement> {
  const kids: Array<Y.XmlText | Y.XmlElement> = [];
  let cur: Y.XmlText | null = null;
  let pos = 0;
  for (const run of inline) {
    if (run.t === 'text') {
      if (cur === null) { cur = new Y.XmlText(); kids.push(cur); pos = 0; }
      cur.insert(pos, run.s, markAttrs(run.m));
      pos += run.s.length;
    } else {
      cur = null;
      const el = new Y.XmlElement(run.t);
      if (run.t === 'wikilink') for (const [k, v] of Object.entries(run.a)) el.setAttribute(k, v as string);
      kids.push(el);
    }
  }
  return kids;
}

export function irToY(b: Block): Y.XmlElement {
  const el = shellOf(b);
  if (b.inline !== undefined) el.insert(0, inlineNodes(b.inline));
  else if (b.children !== undefined) el.insert(0, b.children.map(irToY));
  return el;
}

// ---- Y -> IR --------------------------------------------------------------------------------------------------------------------------------------------------
function marksFromDelta(attributes: Record<string, unknown> | undefined): Marks {
  const m: Marks = {};
  if (attributes === undefined) return m;
  for (const k of MARK_ORDER) if (attributes[k] !== undefined && attributes[k] !== null && attributes[k] !== false) m[k] = true;
  const link = attributes['link'];
  if (typeof link === 'object' && link !== null && typeof (link as { href?: unknown }).href === 'string') m.link = (link as { href: string }).href;
  return normalizeMarks(m);
}

export function yToIR(el: Y.XmlElement): Block {
  const attrs: Block['attrs'] = {};
  const raw = el.getAttributes() as Record<string, unknown>;
  const id = typeof raw[BLOCK_ID_ATTR] === 'string' && (raw[BLOCK_ID_ATTR] as string).length > 0 ? (raw[BLOCK_ID_ATTR] as string) : undefined;
  if (el.nodeName === 'heading') attrs['level'] = Math.min(6, Math.max(1, Number(raw['level']) || 1));
  if (el.nodeName === 'orderedList' && Number.isInteger(Number(raw['start'])) && Number(raw['start']) !== 1) attrs['start'] = Number(raw['start']);
  if (el.nodeName === 'codeBlock' && typeof raw['language'] === 'string' && raw['language'] !== '') attrs['language'] = raw['language'] as string;
  if (el.nodeName === 'taskItem') attrs['checked'] = String(raw['checked']) === 'true';
  const block: Block = { type: el.nodeName, attrs, ...(id !== undefined ? { id } : {}) };
  if (TEXT_LEAF.has(el.nodeName)) {
    const inline: Inline[] = [];
    el.forEach((child) => {
      if (child instanceof Y.XmlText) {
        for (const op of child.toDelta() as Array<{ insert?: unknown; attributes?: Record<string, unknown> }>) if (typeof op.insert === 'string') inline.push({ t: 'text', s: op.insert, m: marksFromDelta(op.attributes) });
      } else if (child instanceof Y.XmlElement) {
        if (child.nodeName === 'hardBreak') inline.push({ t: 'hardBreak' });
        else if (child.nodeName === 'wikilink') {
          const a = child.getAttributes() as Record<string, unknown>;
          const w: WikilinkAttrs = {};
          for (const k of ['targetText', 'targetItemId', 'blockId', 'label'] as const) if (typeof a[k] === 'string' && a[k] !== '') w[k] = a[k] as string;
          inline.push({ t: 'wikilink', a: w });
        }
      }
    });
    block.inline = el.nodeName === 'codeBlock' || el.nodeName === 'mathBlock' ? inline : normalizeInline(inline);
  } else if (el.nodeName !== 'horizontalRule') {
    const children: Block[] = [];
    el.forEach((child) => { if (child instanceof Y.XmlElement) children.push(yToIR(child)); });
    block.children = children;
  }
  return block;
}

export function docToIR(doc: Y.Doc): Block[] {
  const out: Block[] = [];
  doc.getXmlFragment(CONTENT_FIELD).forEach((child) => { if (child instanceof Y.XmlElement) out.push(yToIR(child)); });
  return out;
}

// ---- the doc, written in bounded transactions -----------------------------------------------------------------------------------------------------
export const TRANSACTION_BUDGET = 48 * 1024; // aims under the 64 KiB of PD-161 with margin; measured, see RESULTS.md

const encoder = new TextEncoder();
/** A cheap upper-ish estimate of a block's encoded update size (text bytes plus per-node and per-run overhead). */
export function estimate(b: Block): number {
  let n = 24 + 16 * Object.keys(b.attrs).length + (b.id !== undefined ? 24 : 0);
  for (const r of b.inline ?? []) n += r.t === 'text' ? encoder.encode(r.s).byteLength + 12 + (Object.keys(r.m).length > 0 ? 24 : 0) : 40;
  for (const c of b.children ?? []) n += estimate(c);
  return n;
}

/** Insert `blocks` into `parent` at `index`, each transaction at most about `budget` bytes; a block larger than that is created as a shell and filled in chunks. */
export function insertBlocksChunked(doc: Y.Doc, parent: Y.XmlFragment | Y.XmlElement, index: number, blocks: Block[], budget = TRANSACTION_BUDGET, origin?: unknown): number {
  let at = index;
  let group: Block[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (group.length === 0) return;
    const nodes = group.map(irToY);
    const position = at;
    doc.transact(() => parent.insert(position, nodes), origin);
    at += group.length;
    group = [];
    bytes = 0;
  };
  for (const b of blocks) {
    const cost = estimate(b);
    if (cost > budget) {
      flush();
      const shell = shellOf(b);
      const position = at;
      doc.transact(() => parent.insert(position, [shell]), origin);
      at += 1;
      if (b.children !== undefined) insertBlocksChunked(doc, shell, 0, b.children, budget, origin);
      else if (b.inline !== undefined) fillInlineChunked(doc, shell, b.inline, budget, origin);
      continue;
    }
    if (bytes + cost > budget) flush();
    group.push(b);
    bytes += cost;
  }
  flush();
  return at - index;
}

function fillInlineChunked(doc: Y.Doc, shell: Y.XmlElement, inline: Inline[], budget: number, origin: unknown): void {
  // split every long text run into pieces of about `budget` characters and append each piece in its own transaction
  const pieces: Inline[] = [];
  for (const run of inline) {
    if (run.t === 'text' && run.s.length > budget / 2) for (let k = 0; k < run.s.length; k += Math.floor(budget / 2)) pieces.push({ t: 'text', s: run.s.slice(k, k + Math.floor(budget / 2)), m: run.m });
    else pieces.push(run);
  }
  let text: Y.XmlText | null = null;
  let group: Inline[] = [];
  let bytes = 0;
  const flush = (): void => {
    if (group.length === 0) return;
    const runs = group;
    doc.transact(() => {
      // one applyDelta per run of text: Y.Text.insert walks the item list from the start on every call (no search markers), so a paragraph
      // of tens of thousands of formatted runs is quadratic when inserted run by run; applyDelta walks once to the end, then inserts sequentially
      let delta: Array<Record<string, unknown>> = [];
      const flushDelta = (): void => { if (text !== null && delta.length > 0) { const len = (text as Y.XmlText).length; (text as Y.XmlText).applyDelta(len > 0 ? [{ retain: len }, ...delta] : delta); } delta = []; };
      for (const run of runs) {
        if (run.t === 'text') {
          if (text === null) { text = new Y.XmlText(); shell.insert(shell.length, [text]); }
          const attrs = markAttrs(run.m);
          delta.push(Object.keys(attrs).length > 0 ? { insert: run.s, attributes: attrs } : { insert: run.s });
        } else { flushDelta(); shell.insert(shell.length, [inlineNodes([run])[0] as Y.XmlElement]); text = null; }
      }
      flushDelta();
    }, origin);
    group = [];
    bytes = 0;
  };
  for (const run of pieces) {
    const cost = run.t === 'text' ? encoder.encode(run.s).byteLength + 36 : 40;
    if (bytes + cost > budget) flush();
    group.push(run);
    bytes += cost;
  }
  flush();
}

export interface MarkdownToDocOptions extends ParseOptions {
  makeId: IdFactory;
  budget?: number;
}
export interface MarkdownToDocResult {
  doc: Y.Doc;
  frontMatter: string | null;
  blocks: number;
  /** The size of every update the build emitted, in order. */
  updateSizes: number[];
}

export function markdownToDoc(markdown: string, options: MarkdownToDocOptions): MarkdownToDocResult {
  const { blocks, frontMatter } = markdownToIR(markdown, options);
  ensureIds(blocks, new Set(), options.makeId);
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(CONTENT_FIELD);
  const updateSizes: number[] = [];
  doc.on('update', (u: Uint8Array) => updateSizes.push(u.byteLength));
  insertBlocksChunked(doc, fragment, 0, blocks, options.budget ?? TRANSACTION_BUDGET, 'markdown-import');
  return { doc, frontMatter, blocks: blocks.length, updateSizes };
}
