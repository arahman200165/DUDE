import { TAGS_PER_ITEM_MAX, TITLE_MAX_LENGTH, COLLECTION_NAME_MAX_LENGTH, CAPTURE_URL_MAX_LENGTH } from '../limits.js';
import { isItemType, normalizeTagName } from '../item.js';
import type { ItemMeta } from '../item.js';

/**
 * The front matter of a mirror file (32-SS3, Milestone 919, PD-195): `savesphere_id`, `type`, `title`, `tags`, `notebooks`, `created`, `updated` and (for a bookmark) `url`, written as a strict,
 * safe subset of YAML and read back the same way. Pure.
 *
 * Why a subset: the file is edited by other tools, so everything in it is untrusted. The reader accepts flat `key: value` lines whose values are double- or single-quoted strings, plain scalars,
 * flow lists of those (`[a, "b c"]`) and block lists (`- x`). It REFUSES (the whole block is `unsupported-syntax`, so nothing in it is read) anchors (`&a`), aliases (`*a`), tags (`!!t`), the
 * merge key (`<<`), directives (`%`), tab indentation and any top-level line that is not a `key:` line, a list item, a comment or blank; it refuses more than 64 KiB, 500 lines or a 4000-character
 * line. Nothing is ever evaluated, so there is no expansion to attack.
 *
 * Unknown keys (a user's own `aliases:`, `cssclass:`, a block scalar...) are PRESERVED verbatim, comments and order included: `emitMirrorFrontMatter(fields, previousRaw)` rewrites only the lines of the
 * known keys, in place, and appends a known key that is missing. The document has no front-matter field, so the engine stores the raw block beside the document and re-emits it on every write.
 *
 * What an edit means (`frontMatterToOps`): a changed `title` is an `item.update`; `tags` and `notebooks` are the wanted sets, so a missing line means "unchanged" (never "remove everything") and
 * `[]` means none; `savesphere_id`, `type`, `created`, `updated` and `url` are read-only (a change is reported, never applied). The operations are the SS1/SS2 metadata operation vocabulary
 * (`apps/hub` `MetadataOp`, `@dude-devtools/contracts/hub` `SaveSphereMetadataOp`): `item.update`, `tag.add`, `tag.remove`, `member.add`, `member.remove`. No new kind.
 */

export const MIRROR_FRONT_MATTER_MAX_BYTES = 64 * 1024;
export const MIRROR_FRONT_MATTER_MAX_LINES = 500;
export const MIRROR_FRONT_MATTER_MAX_LINE = 4000;
export const MIRROR_FRONT_MATTER_KEYS = ['savesphere_id', 'type', 'title', 'tags', 'notebooks', 'created', 'updated', 'url'] as const;
export type MirrorFrontMatterKey = (typeof MIRROR_FRONT_MATTER_KEYS)[number];
const KNOWN = new Set<string>(MIRROR_FRONT_MATTER_KEYS);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LIST_ITEMS_MAX = 100;

// ---- splitting and composing a whole file ---------------------------------------------------------------------------------------------------------------------

export interface MirrorFileParts { frontMatterRaw: string | null; body: string }

/** Whether a raw front matter block can be written between fences: non-blank and with no line that would close it. */
export function isEmittableFrontMatter(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0 && !/^(?:---|\.\.\.)[ \t]*\r?$/m.test(raw);
}

/** Splits a mirror file into its leading `---` front matter block (raw, without fences) and the body. CRLF and a BOM are accepted. A file with no closing fence has no front matter. */
export function splitMirrorFile(text: string): MirrorFileParts {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
  if (m === null) return { frontMatterRaw: null, body: source };
  return { frontMatterRaw: m[1]!, body: source.slice(m[0].length).replace(/^\r?\n/, '') };
}

/** The exact layout `noteToMarkdown(doc, { frontMatterRaw })` writes: fences, a blank line, the body. An unusable raw block is left out. */
export function composeMirrorFile(frontMatterRaw: string | null | undefined, body: string): string {
  if (!isEmittableFrontMatter(frontMatterRaw)) return body;
  const head = `---\n${frontMatterRaw.replace(/\r?\n$/, '')}\n---\n`;
  return body.length === 0 ? head : `${head}\n${body}`;
}

// ---- emitting ---------------------------------------------------------------------------------------------------------------------------------------------------------

export interface MirrorFrontMatterFields {
  savesphereId: string;
  type: string;
  title: string;
  /** Normalized tag names. */
  tags: readonly string[];
  /** Names of the notebooks the item belongs to. */
  notebooks: readonly string[];
  created: string;
  updated: string;
  /** A bookmark's URL; null or absent for other types. */
  url?: string | null;
}

/** A double-quoted YAML string: backslash, quote and control characters escaped, line and paragraph separators and lone surrogates made safe. */
export function yamlQuote(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const ch = value[i]!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f || c === 0x85 || c === 0x2028 || c === 0x2029 || c === 0xfeff) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { out += ch + value[i + 1]!; i++; }
    else if (c >= 0xd800 && c <= 0xdfff) out += '\\ufffd';
    else out += ch;
  }
  return `${out}"`;
}

const PLAIN_TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9:.]+(?:Z|[+-][0-9:]+)?)?$/;
const plainOrQuoted = (value: string, plain: RegExp): string => (plain.test(value) ? value : yamlQuote(value));

function emitList(key: string, items: readonly string[]): string[] {
  return items.length === 0 ? [`${key}: []`] : [`${key}:`, ...items.map((item) => `  - ${yamlQuote(item)}`)];
}

function knownEntries(fields: MirrorFrontMatterFields): Map<MirrorFrontMatterKey, string[]> {
  const entries = new Map<MirrorFrontMatterKey, string[]>();
  entries.set('savesphere_id', [`savesphere_id: ${plainOrQuoted(fields.savesphereId, ID_RE)}`]);
  entries.set('type', [`type: ${plainOrQuoted(fields.type, /^[a-z-]{1,32}$/)}`]);
  entries.set('title', [`title: ${yamlQuote(fields.title)}`]);
  entries.set('tags', emitList('tags', fields.tags));
  entries.set('notebooks', emitList('notebooks', fields.notebooks));
  entries.set('created', [`created: ${plainOrQuoted(fields.created, PLAIN_TIMESTAMP)}`]);
  entries.set('updated', [`updated: ${plainOrQuoted(fields.updated, PLAIN_TIMESTAMP)}`]);
  if (fields.url !== undefined && fields.url !== null && fields.url.length > 0) entries.set('url', [`url: ${yamlQuote(fields.url)}`]);
  return entries;
}

interface Segment { key: string | null; lines: string[] }

const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_.-]{0,63})[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;
const isBlankOrComment = (line: string): boolean => /^\s*(?:#.*)?$/.test(line);

type SplitResult = { ok: true; segments: Segment[] } | { ok: false; reason: MirrorFrontMatterRefusal };
export type MirrorFrontMatterRefusal = 'too-large' | 'unsupported-syntax' | 'duplicate-key';

/** The value text that follows a `key:` or `- `, without a trailing comment (quote-aware), or null when a quote never closes. */
function valueText(rest: string): string | null {
  let quote: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote === '"') { if (ch === '\\') i++; else if (ch === '"') quote = null; continue; }
    if (quote === "'") { if (ch === "'") { if (rest[i + 1] === "'") i++; else quote = null; } continue; }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[,]/.test(rest[i - 1]!))) { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(rest[i - 1]!))) return rest.slice(0, i).trimEnd();
  }
  return quote === null ? rest.trimEnd() : null;
}

const ANCHOR_LIKE = /^[&*!]/;

function splitSegments(raw: string): SplitResult {
  if (raw.length > MIRROR_FRONT_MATTER_MAX_BYTES * 2 || utf8Length(raw) > MIRROR_FRONT_MATTER_MAX_BYTES) return { ok: false, reason: 'too-large' };
  const lines = raw.split(/\r?\n/);
  if (lines.length > MIRROR_FRONT_MATTER_MAX_LINES) return { ok: false, reason: 'too-large' };
  const segments: Segment[] = [{ key: null, lines: [] }];
  for (const line of lines) {
    if (line.length > MIRROR_FRONT_MATTER_MAX_LINE) return { ok: false, reason: 'too-large' };
    const current = segments[segments.length - 1]!;
    if (isBlankOrComment(line)) { current.lines.push(line); continue; }
    if (/^\t/.test(line) || /^ *\t/.test(line)) return { ok: false, reason: 'unsupported-syntax' };
    if (/^[ ]+/.test(line)) {
      // indented: a continuation of the current key (a list item or a block scalar line); nothing may be indented before the first key
      if (current.key === null) return { ok: false, reason: 'unsupported-syntax' };
      const item = /^ +- +(.*)$/.exec(line);
      if (item !== null && ANCHOR_LIKE.test(item[1]!)) return { ok: false, reason: 'unsupported-syntax' };
      current.lines.push(line);
      continue;
    }
    if (/^-(?: |$)/.test(line)) {
      if (current.key === null) return { ok: false, reason: 'unsupported-syntax' };
      if (ANCHOR_LIKE.test(line.slice(2).trimStart())) return { ok: false, reason: 'unsupported-syntax' };
      current.lines.push(line);
      continue;
    }
    const m = KEY_LINE.exec(line);
    if (m === null || /^%/.test(line)) return { ok: false, reason: 'unsupported-syntax' };
    const key = m[1]!;
    if (key === '<<') return { ok: false, reason: 'unsupported-syntax' };
    const value = (m[2] ?? '').trimStart();
    if (ANCHOR_LIKE.test(value)) return { ok: false, reason: 'unsupported-syntax' };
    segments.push({ key, lines: [line] });
  }
  const seen = new Set<string>();
  for (const seg of segments) {
    if (seg.key === null || !KNOWN.has(seg.key)) continue;
    if (seen.has(seg.key)) return { ok: false, reason: 'duplicate-key' };
    seen.add(seg.key);
  }
  return { ok: true, segments };
}

function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
  }
  return n;
}

/** The trailing blank and comment lines of a segment (they sit before the next key and are kept when the key's own lines are replaced). */
function trailingLines(lines: string[]): { own: string[]; tail: string[] } {
  let end = lines.length;
  while (end > 1 && /^(?:#.*)?\s*$/.test(lines[end - 1]!) && !/^ +/.test(lines[end - 1]!)) end--;
  return { own: lines.slice(0, end), tail: lines.slice(end) };
}

/**
 * The raw front matter (no fences) for `fields`. With `previousRaw`, unknown keys, comments and the order of the keys are kept as they were and only the known keys are rewritten; a known key that is
 * missing is appended. If `previousRaw` is not a readable block (refused syntax, too large), it is dropped and a fresh block is written: nothing unsafe is carried forward.
 */
export function emitMirrorFrontMatter(fields: MirrorFrontMatterFields, previousRaw?: string | null): string {
  const fresh = knownEntries(fields);
  const prior = previousRaw === undefined || previousRaw === null || previousRaw.trim().length === 0 ? null : splitSegments(previousRaw);
  const out: string[] = [];
  const written = new Set<string>();
  if (prior !== null && prior.ok) {
    for (const seg of prior.segments) {
      if (seg.key === null) { out.push(...seg.lines.filter((l, i, all) => !(i === all.length - 1 && l === '' && all.length === 1))); continue; }
      if (KNOWN.has(seg.key) && fresh.has(seg.key as MirrorFrontMatterKey)) {
        out.push(...fresh.get(seg.key as MirrorFrontMatterKey)!, ...trailingLines(seg.lines).tail);
        written.add(seg.key);
      } else if (KNOWN.has(seg.key)) {
        // a known key that no longer applies (a `url` on a note): dropped with its own lines, its trailing comments stay
        out.push(...trailingLines(seg.lines).tail);
      } else out.push(...seg.lines);
    }
  }
  for (const key of MIRROR_FRONT_MATTER_KEYS) {
    if (written.has(key)) continue;
    const lines = fresh.get(key);
    if (lines !== undefined) out.push(...lines);
  }
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  return out.join('\n');
}

// ---- reading ------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ParsedMirrorFields {
  savesphereId?: string;
  type?: string;
  title?: string;
  tags?: string[];
  notebooks?: string[];
  created?: string;
  updated?: string;
  url?: string;
}

export type ParsedMirrorFrontMatter =
  | { ok: true; fields: ParsedMirrorFields; /** Known keys present but with a value this reader refuses (ignored, never applied). */ invalidKeys: string[]; /** Tag texts that are not valid tag names. */ invalidTags: string[] }
  | { ok: false; reason: MirrorFrontMatterRefusal };

const CTRL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

function decodeDouble(body: string): string | null {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== '\\') { out += ch; continue; }
    const next = body[++i];
    switch (next) {
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case '/': out += '/'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case '0': out += '\0'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'x': case 'u': case 'U': {
        const width = next === 'x' ? 2 : next === 'u' ? 4 : 8;
        const hex = body.slice(i + 1, i + 1 + width);
        if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
        const code = parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
        out += String.fromCodePoint(code);
        i += width;
        break;
      }
      default: return null;
    }
  }
  return out;
}

/** One scalar: a double-quoted, single-quoted or plain string. Null when it is not one this reader accepts. */
function scalar(text: string): string | null {
  const t = text.trim();
  if (t.length === 0) return '';
  if (t[0] === '"') return t.length >= 2 && t[t.length - 1] === '"' ? decodeDouble(t.slice(1, -1)) : null;
  if (t[0] === "'") return t.length >= 2 && t[t.length - 1] === "'" ? t.slice(1, -1).replace(/''/g, "'") : null;
  if (/^[-?:,[\]{}#&*!|>%@`]/.test(t) || /:\s|\s#/.test(t)) return null;
  return t;
}

/** The items of a flow list `[a, "b, c", 'd']`, or null when it is not a flat list of scalars. */
function flowList(text: string): string[] | null {
  const t = text.trim();
  if (t[0] !== '[' || t[t.length - 1] !== ']') return null;
  const inner = t.slice(1, -1);
  const items: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote !== null) {
      current += ch;
      if (quote === '"' && ch === '\\') { current += inner[++i] ?? ''; continue; }
      if (ch === quote) { if (quote === "'" && inner[i + 1] === "'") { current += "'"; i++; } else quote = null; }
      continue;
    }
    if (ch === '"' || ch === "'") { if (current.trim() === '') { quote = ch; current += ch; continue; } return null; }
    if (ch === ',') { items.push(current); current = ''; continue; }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return null;
    current += ch;
  }
  if (quote !== null) return null;
  if (current.trim() !== '' || items.length > 0) items.push(current);
  if (items.length > LIST_ITEMS_MAX) return null;
  const out: string[] = [];
  for (const raw of items) {
    if (raw.trim() === '') return null;
    const s = scalar(raw);
    if (s === null) return null;
    out.push(s);
  }
  return out;
}

function listValue(seg: Segment): string[] | null {
  const first = KEY_LINE.exec(seg.lines[0]!)!;
  const inline = valueText((first[2] ?? '').trimStart());
  if (inline === null) return null;
  const rest = seg.lines.slice(1).filter((l) => !isBlankOrComment(l));
  if (inline !== '') return rest.length === 0 ? flowList(inline) : null;
  const items: string[] = [];
  for (const line of rest) {
    const m = /^ *- +(.*)$/.exec(line) ?? /^ *-$/.exec(line);
    if (m === null) return null;
    const v = valueText(m[1] ?? '');
    const s = v === null ? null : scalar(v);
    if (s === null) return null;
    items.push(s);
    if (items.length > LIST_ITEMS_MAX) return null;
  }
  return items;
}

function stringValue(seg: Segment): string | null {
  const first = KEY_LINE.exec(seg.lines[0]!)!;
  if (seg.lines.slice(1).some((l) => !isBlankOrComment(l))) return null;
  const v = valueText((first[2] ?? '').trimStart());
  return v === null ? null : scalar(v);
}

/** Reads the known keys of a raw front matter block. Never throws. Unknown keys are not interpreted (they are preserved by `emitMirrorFrontMatter`). */
export function parseMirrorFrontMatter(raw: string): ParsedMirrorFrontMatter {
  const split = splitSegments(raw);
  if (!split.ok) return split;
  const fields: ParsedMirrorFields = {};
  const invalidKeys: string[] = [];
  const invalidTags: string[] = [];
  for (const seg of split.segments) {
    if (seg.key === null || !KNOWN.has(seg.key)) continue;
    const key = seg.key as MirrorFrontMatterKey;
    if (key === 'tags' || key === 'notebooks') {
      const items = listValue(seg);
      if (items === null || items.some((s) => CTRL.test(s))) { invalidKeys.push(key); continue; }
      if (key === 'tags') {
        const tags: string[] = [];
        for (const item of items) {
          if (item.trim().length === 0) continue;
          const name = normalizeTagName(item);
          if (name === null) invalidTags.push(item.slice(0, 80));
          else if (!tags.includes(name)) tags.push(name);
        }
        if (tags.length > TAGS_PER_ITEM_MAX) { invalidKeys.push(key); continue; }
        fields.tags = tags;
      } else {
        const names = items.map((n) => n.normalize('NFC').trim()).filter((n) => n.length > 0);
        if (names.length > TAGS_PER_ITEM_MAX || names.some((n) => n.length > COLLECTION_NAME_MAX_LENGTH)) { invalidKeys.push(key); continue; }
        fields.notebooks = [...new Set(names)];
      }
      continue;
    }
    const value = stringValue(seg);
    const limit = key === 'title' ? TITLE_MAX_LENGTH : key === 'url' ? CAPTURE_URL_MAX_LENGTH : 80;
    if (value === null || CTRL.test(value) || value.length > limit) { invalidKeys.push(key); continue; }
    if (key === 'savesphere_id') { if (ID_RE.test(value)) fields.savesphereId = value; else invalidKeys.push(key); }
    else if (key === 'type') { if (isItemType(value)) fields.type = value; else invalidKeys.push(key); }
    else if (key === 'title') fields.title = value.normalize('NFC');
    else if (key === 'created') fields.created = value;
    else if (key === 'updated') fields.updated = value;
    else fields.url = value;
  }
  return { ok: true, fields, invalidKeys, invalidTags };
}

// ---- edited front matter to metadata operations -------------------------------------------------------------------------------------------------------

/** The metadata operations this module produces: a subset of the SS1/SS2 vocabulary, with exactly its shapes. */
export type MirrorMetadataOp =
  | { type: 'item.update'; id: string; basedOnRevision: number; patch: { title: string }; base?: ItemMeta }
  | { type: 'tag.add'; itemId: string; name: string }
  | { type: 'tag.remove'; itemId: string; name: string }
  | { type: 'member.add'; itemId: string; collectionId: string }
  | { type: 'member.remove'; itemId: string; collectionId: string };

export interface MirrorItemState {
  itemId: string;
  /** The item's metadata revision (`basedOnRevision`, at least 1). */
  revision: number;
  title: string;
  tags: readonly string[];
  /** Every collection the item belongs to (notebooks and plain collections). */
  collectionIds: readonly string[];
  base?: ItemMeta;
  /** The values of the read-only keys as the item has them, to report an edit of one. */
  readOnly?: { type?: string; created?: string; updated?: string; url?: string | null };
}

export interface MirrorNotebookRef { id: string; name: string; kind?: 'notebook' | 'collection' }

export interface MirrorFrontMatterChange {
  ops: MirrorMetadataOp[];
  /** Notebook names that match no notebook (a typo or a new name): no operation, and no removal while any name is unresolved. */
  unresolvedNotebooks: string[];
  /** Names that match several notebooks the item is not already in. */
  ambiguousNotebooks: string[];
  /** Read-only keys whose value was edited. */
  ignoredReadOnly: string[];
  /** The file's `savesphere_id` is another item's: nothing is applied. */
  idMismatch: boolean;
}

/** The operations an edited front matter asks for, against the item's current state. Pure; the caller wraps each op in an envelope with its own op ID. */
export function frontMatterToOps(parsed: ParsedMirrorFields, current: MirrorItemState, notebooks: readonly MirrorNotebookRef[]): MirrorFrontMatterChange {
  const change: MirrorFrontMatterChange = { ops: [], unresolvedNotebooks: [], ambiguousNotebooks: [], ignoredReadOnly: [], idMismatch: false };
  if (parsed.savesphereId !== undefined && parsed.savesphereId !== current.itemId) { change.idMismatch = true; return change; }

  if (parsed.title !== undefined && parsed.title.trim().length > 0 && parsed.title !== current.title) {
    change.ops.push({ type: 'item.update', id: current.itemId, basedOnRevision: Math.max(1, current.revision), patch: { title: parsed.title }, ...(current.base === undefined ? {} : { base: current.base }) });
  }

  if (parsed.tags !== undefined) {
    const have = new Set(current.tags);
    const want = new Set(parsed.tags);
    for (const name of parsed.tags) if (!have.has(name)) change.ops.push({ type: 'tag.add', itemId: current.itemId, name });
    for (const name of current.tags) if (!want.has(name)) change.ops.push({ type: 'tag.remove', itemId: current.itemId, name });
  }

  if (parsed.notebooks !== undefined) {
    const books = notebooks.filter((n) => n.kind !== 'collection');
    const member = new Set(current.collectionIds);
    const currentBooks = new Set(books.filter((n) => member.has(n.id)).map((n) => n.id));
    const wanted = new Set<string>();
    for (const name of parsed.notebooks) {
      const exact = books.filter((n) => n.name.normalize('NFC').trim() === name);
      const pool = exact.length > 0 ? exact : books.filter((n) => n.name.normalize('NFC').trim().toLowerCase() === name.toLowerCase());
      const inItem = pool.filter((n) => currentBooks.has(n.id));
      const pick = pool.length === 1 ? pool[0] : inItem.length === 1 ? inItem[0] : undefined;
      if (pool.length === 0) change.unresolvedNotebooks.push(name);
      else if (pick === undefined) change.ambiguousNotebooks.push(name);
      else wanted.add(pick.id);
    }
    for (const id of [...wanted].sort()) if (!currentBooks.has(id)) change.ops.push({ type: 'member.add', itemId: current.itemId, collectionId: id });
    if (change.unresolvedNotebooks.length === 0 && change.ambiguousNotebooks.length === 0) {
      for (const id of [...currentBooks].sort()) if (!wanted.has(id)) change.ops.push({ type: 'member.remove', itemId: current.itemId, collectionId: id });
    }
  }

  const ro = current.readOnly;
  if (ro !== undefined) {
    if (parsed.type !== undefined && ro.type !== undefined && parsed.type !== ro.type) change.ignoredReadOnly.push('type');
    if (parsed.created !== undefined && ro.created !== undefined && parsed.created !== ro.created) change.ignoredReadOnly.push('created');
    if (parsed.updated !== undefined && ro.updated !== undefined && parsed.updated !== ro.updated) change.ignoredReadOnly.push('updated');
    if (parsed.url !== undefined && (ro.url ?? undefined) !== undefined && parsed.url !== ro.url) change.ignoredReadOnly.push('url');
  }
  return change;
}
