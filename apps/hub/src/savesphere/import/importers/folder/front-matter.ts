/**
 * The front matter of a third-party Markdown file (32-SS3, Milestone 914, PD-197), read by a deliberately tiny subset parser. It is NOT YAML: it never evaluates anything and has no anchors, aliases,
 * merge keys, tags (`!!`), multi-document streams or nested maps, so a hostile block cannot expand, run or allocate beyond its own size. What it reads:
 *
 * - a block that is the very first thing in the file: a `---` line, up to 200 lines and 16 KiB of `key: value` lines, and a closing `---` (or `...`) line;
 * - `key: value` (a plain, `'single'` or `"double"` quoted string; every scalar is kept as text), `key: [a, b]` (an inline list), a block list (`key:` then indented `- item` lines) and a block scalar (`key: |`
 *   or `>` then indented lines);
 * - keys are `A-Z a-z 0-9 _ - . space`, 1 to 64 characters; a nested map or any other indented line under a key is ignored, `<<`, `__proto__`, `constructor` and `prototype` are never keys;
 * - values are clipped (500 characters; a list keeps 100 items), at most 60 keys are kept, and a block with a line it cannot place is NOT front matter at all (the file stays as it is).
 *
 * A trailing ` ^id` anywhere is not read here or anywhere else for third-party Markdown (PD-195).
 */
export type FrontMatterValue = string | string[];

export interface FrontMatterResult {
  /** The parsed keys, or null when the file has no front matter (or its block is not one). */
  data: Record<string, FrontMatterValue> | null;
  /** The text after the block, or the whole text when there is none. */
  body: string;
}

const RAW_MAX_BYTES = 16 * 1024;
const LINES_MAX = 200;
const KEYS_MAX = 60;
const VALUE_MAX = 500;
const LIST_MAX = 100;
const FORBIDDEN = new Set(['<<', '__proto__', 'constructor', 'prototype']);
const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_ .-]{0,63}):(?:[ \t]+(.*))?$/;

function unquote(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') return text.slice(1, -1).replace(/\\(["\\nt])/g, (_w, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  if (text.length >= 2 && text[0] === "'" && text[text.length - 1] === "'") return text.slice(1, -1).replace(/''/g, "'");
  return text.replace(/\s+#.*$/, '').trim();
}

/** The items of an inline list `[a, "b, c", d]` (no nesting): split on commas outside quotes. */
function inlineList(raw: string): string[] | null {
  const text = raw.trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const inner = text.slice(1, -1);
  const items: string[] = [];
  let current = '';
  let quote = '';
  for (const ch of inner) {
    if (quote !== '') { current += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === ',') { items.push(current); current = ''; continue; }
    current += ch;
  }
  items.push(current);
  return items.map(unquote).filter((item) => item.length > 0).slice(0, LIST_MAX).map((item) => item.slice(0, VALUE_MAX));
}

export function parseFrontMatter(text: string): FrontMatterResult {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const none: FrontMatterResult = { data: null, body: source };
  if (!/^---[ \t]*\r?\n/.test(source)) return none;
  // Find the closing line within the bounds, scanning line by line (no backtracking pattern over the file).
  const lines: string[] = [];
  let at = source.indexOf('\n') + 1;
  let closedAt = -1;
  while (at < source.length && lines.length <= LINES_MAX && at <= RAW_MAX_BYTES * 2) {
    let end = source.indexOf('\n', at);
    if (end < 0) end = source.length;
    const line = source.slice(at, end).replace(/\r$/, '');
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) { closedAt = end + 1; break; }
    lines.push(line);
    at = end + 1;
  }
  if (closedAt < 0 || lines.join('\n').length > RAW_MAX_BYTES) return none;

  const data: Record<string, FrontMatterValue> = Object.create(null) as Record<string, FrontMatterValue>;
  let keys = 0;
  let sawKey = false;
  let index = 0;
  const indented = (line: string): boolean => /^[ \t]+\S/.test(line);
  while (index < lines.length) {
    const line = lines[index]!;
    index += 1;
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    // A merge key (`<<: *base`) is a key this parser never reads: skipped, with what is indented under it, and the block stays front matter.
    if (/^<<[ \t]*:/.test(line)) { while (index < lines.length && indented(lines[index]!)) index += 1; continue; }
    const match = KEY_LINE.exec(line);
    if (match === null) return none;
    sawKey = true;
    const key = match[1]!.trim();
    const rest = (match[2] ?? '').trim();
    const forbidden = FORBIDDEN.has(key);
    // The continuation lines of this key: the indented ones (and blank ones between them).
    const block: string[] = [];
    while (index < lines.length && (indented(lines[index]!) || (lines[index]!.trim().length === 0 && index + 1 < lines.length && indented(lines[index + 1]!)))) { block.push(lines[index]!); index += 1; }
    if (forbidden || (keys >= KEYS_MAX && !(key in data))) continue;
    let value: FrontMatterValue | undefined;
    if (rest.length === 0) {
      const items = block.map((entry) => /^\s+-\s+(.*)$/.exec(entry)?.[1]).filter((item): item is string => item !== undefined).map((item) => unquote(item).slice(0, VALUE_MAX)).filter((item) => item.length > 0);
      if (items.length > 0) value = items.slice(0, LIST_MAX);
      // `key:` with nothing under it, or a nested map, has no value to keep.
    } else if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest[0] === '>';
      const joined = block.map((entry) => entry.trim()).join(folded ? ' ' : '\n').trim();
      if (joined.length > 0) value = joined.slice(0, VALUE_MAX);
    } else if (rest.startsWith('[')) {
      value = inlineList(rest) ?? unquote(rest).slice(0, VALUE_MAX);
    } else if (rest.startsWith('{')) {
      value = undefined;
    } else {
      const scalar = unquote(rest).slice(0, VALUE_MAX);
      if (scalar.length > 0) value = scalar;
    }
    if (value !== undefined) { if (!(key in data)) keys += 1; data[key] = value; }
  }
  if (!sawKey) return none;
  return { data, body: source.slice(closedAt) };
}

/** Tag names from a front matter value: a list, or one string split on commas and spaces; a leading `#` is dropped. */
export function tagsOf(value: FrontMatterValue | undefined): string[] {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : value.split(/[,\s]+/);
  return parts.map((part) => part.trim().replace(/^#+/, '')).filter((part) => part.length > 0);
}
