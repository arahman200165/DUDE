import { LINK_LABEL_MAX_LENGTH, formatWikilink } from '@dude-devtools/savesphere';
import type { ArchiveEntry, ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { attachmentMediaType, cleanTitle, importBlobHref, safeFileName, sha256Hex } from '../import-text.js';
import { parseFrontMatter, tagsOf } from './front-matter.js';

/**
 * The folders-of-files-and-Markdown importer (32-SS3, Milestone 914, PD-197, PD-182, PD-195). The input is a ZIP of a folder (the desktop's "Import a folder" stages one under the kind
 * `folder-markdown`: relative paths, no absolute ones) or one Markdown or text file.
 *
 * - **Notes.** A `.md`, `.markdown` or `.txt` file is a note. Markdown is read as Markdown (front matter removed first, no `^id` suffix honoured: PD-195), a `.txt` is read as plain paragraphs. The
 *   source id is the archive path, so a re-run skips an unchanged file and makes a new version of an edited one. The title is the front matter `title`, else the file name without its extension.
 * - **Structure.** The folders are collections: the file's folder path under the run's collection (names over 120 characters are clipped by the framework, depths past the collection limit are flattened with
 *   a warning). Hidden files and folders (a leading `.`: `.git`, `.obsidian`, `.DS_Store`), `__MACOSX`, `Thumbs.db` and `desktop.ini` are not imported and not reported.
 * - **Front matter** (`front-matter.ts`, a tiny safe subset, never YAML evaluation): `title` is the title, `tags` (or `tag`, `keywords`; a list or a comma or space separated string) are tags, and every
 *   key (dates, `aliases`, ...) is kept under `source_meta.frontMatter`. `source_meta` also keeps the file's path, name, size and SHA-256.
 * - **Links.** `[[Target]]`, `[[Target|alias]]`, `[[Target#Heading]]`, `![[Target]]` and relative links `[text](other.md)` that point at another imported note become wikilinks to it, written with the target's
 *   TITLE (the Hub resolves a wikilink by title when the notes are committed, and a link to a note that is committed later resolves then). A target that is not in the archive is left exactly as written (a
 *   wikilink stays an unresolved wikilink: text, resolved if such a note ever appears). Nothing inside a code fence or an inline code span is touched. Two notes with the same title are ambiguous to the
 *   Hub's title resolution: the first in the library wins.
 * - **Attachments.** A local file a note links to (`![alt](pic.png)`, `[the spec](spec.pdf)`, `![[pic.png]]`) becomes an attachment of that note, and the link becomes `[image: alt](<link to the
 *   attachment>)` for an image and `[text](<link>)` for any other file (PD-182). Its type comes from the magic bytes. A path that climbs out of the archive is not a reference.
 * - **Other files.** A file no note references becomes a `file` item (its own source id, its folder's collection). A file over 64 MiB, or past the in-memory budget, is skipped with
 *   `attachment-too-large`; the budget exists because the archive is read in one pass and a file cannot be known to be referenced until the notes have been read.
 * - **Not kept:** file modification times (the archive reader does not expose them; the ZIP the desktop builds does not carry reliable ones either).
 */
export interface FolderLimits {
  /** Bytes of one binary file held for the second pass. */
  maxFileBytes: number;
  /** Bytes of all binary files held. */
  maxBinaryBytes: number;
  /** Bytes of all text files held. */
  maxTextBytes: number;
}

export const FOLDER_DEFAULT_LIMITS: Readonly<FolderLimits> = {
  maxFileBytes: 64 * 1024 * 1024,
  maxBinaryBytes: 256 * 1024 * 1024,
  maxTextBytes: 128 * 1024 * 1024,
};

const TEXT_EXT = new Set(['md', 'markdown', 'txt']);
const JUNK_NAMES = new Set(['thumbs.db', 'desktop.ini', '__macosx']);

interface TextFile { path: string; name: string; stem: string; dir: string[]; markdown: boolean; bytes: Buffer; title: string }
interface BinaryFile { path: string; name: string; bytes: Buffer; sha256: string; mediaType: string }

const extOf = (name: string): string => { const dot = name.lastIndexOf('.'); return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase(); };
const stemOf = (name: string): string => { const dot = name.lastIndexOf('.'); return dot <= 0 ? name : name.slice(0, dot); };

function isHidden(parts: readonly string[]): boolean {
  return parts.some((part) => part.startsWith('.') || JUNK_NAMES.has(part.toLowerCase()));
}

/** Reads an entry up to `max` bytes; over it, the rest is drained and null returned. */
async function readCapped(entry: ArchiveEntry, max: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let total = 0;
  let over = false;
  for await (const chunk of entry.body()) {
    total += chunk.byteLength;
    if (total > max) { over = true; parts.length = 0; continue; }
    if (!over) parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return over ? null : Buffer.concat(parts, total);
}

/** A path made relative to `fromPath`'s folder, with `.` and `..` resolved; undefined when it leaves the archive root. */
function joinPath(fromPath: string, ref: string): string | undefined {
  const out = fromPath.split('/').slice(0, -1);
  for (const segment of ref.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') { if (out.length === 0) return undefined; out.pop(); continue; }
    out.push(segment);
  }
  return out.length === 0 ? undefined : out.join('/');
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'ico', 'heic', 'avif']);

const escapeLabel = (text: string): string => text.replace(/([\\[\]])/g, '\\$1').replace(/\s+/g, ' ').trim();

class Index {
  readonly texts = new Map<string, TextFile>();
  readonly binaries = new Map<string, BinaryFile>();
  private readonly byLower = new Map<string, string>();
  private readonly byStem = new Map<string, string[]>();
  private readonly byTitle = new Map<string, string>();

  addText(file: TextFile): void {
    this.texts.set(file.path, file);
    this.byLower.set(file.path.toLowerCase(), file.path);
    const list = this.byStem.get(file.stem.toLowerCase()) ?? [];
    list.push(file.path);
    this.byStem.set(file.stem.toLowerCase(), list);
  }

  /** Registers a note's title (after front matter is read) so `[[Title]]` finds it when the file name differs. The first note with a title keeps it. */
  addTitle(file: TextFile): void {
    const key = file.title.toLowerCase();
    if (!this.byTitle.has(key)) this.byTitle.set(key, file.path);
  }

  addBinary(file: BinaryFile): void {
    this.binaries.set(file.path, file);
    this.byLower.set(file.path.toLowerCase(), file.path);
  }

  /** An exact path (case-insensitive fallback) in the archive, text or binary. */
  exact(path: string): TextFile | BinaryFile | undefined {
    const key = this.texts.has(path) || this.binaries.has(path) ? path : this.byLower.get(path.toLowerCase());
    return key === undefined ? undefined : this.texts.get(key) ?? this.binaries.get(key);
  }

  /** The target of a wikilink name: a path relative to the note, a path from the root, or a bare name anywhere (the nearest one when several). */
  wiki(name: string, from: string): TextFile | BinaryFile | undefined {
    const clean = name.replace(/\\/g, '/').trim();
    if (clean.length === 0) return undefined;
    const relative = joinPath(from, clean);
    const candidates = [relative, clean.replace(/^\/+/, '')].filter((p): p is string => p !== undefined && p.length > 0);
    for (const path of candidates) {
      const hit = this.exact(path) ?? this.exact(`${path}.md`) ?? this.exact(`${path}.markdown`) ?? this.exact(`${path}.txt`);
      if (hit !== undefined) return hit;
    }
    if (!clean.includes('/')) {
      const stems = this.byStem.get(clean.toLowerCase());
      if (stems !== undefined && stems.length > 0) {
        const dir = from.split('/').slice(0, -1).join('/');
        const nearest = stems.find((p) => p.split('/').slice(0, -1).join('/') === dir) ?? [...stems].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0]!;
        return this.texts.get(nearest);
      }
      const byTitle = this.byTitle.get(clean.toLowerCase());
      if (byTitle !== undefined) return this.texts.get(byTitle);
      const lower = clean.toLowerCase();
      for (const [low, path] of this.byLower) if (low === lower || low.endsWith(`/${lower}`)) return this.binaries.get(path);
    }
    return undefined;
  }
}

const isImage = (file: BinaryFile, embedded: boolean): boolean => file.mediaType.startsWith('image/') || (embedded && IMAGE_EXT.has(extOf(file.name)));

const isText = (file: TextFile | BinaryFile): file is TextFile => 'title' in file;

const LINKS = /(!?)\[\[([^\]\n]{1,300})\]\]|(!?)\[([^\]\n]{0,300})\]\(([^)\s]{1,500})(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;

/** Rewrites the links of one Markdown body (outside code). Referenced binary files are added to `used`. */
function rewriteLinks(markdown: string, from: string, index: Index, used: Map<string, BinaryFile>): string {
  const attachment = (file: BinaryFile, label: string, image: boolean): string => {
    used.set(file.path, file);
    const text = escapeLabel(label.length > 0 ? label : file.name).slice(0, 120);
    return image ? `[image: ${text}](${importBlobHref(file.sha256)})` : `[${text}](${importBlobHref(file.sha256)})`;
  };
  const rewriteLine = (segment: string): string => segment.replace(LINKS, (whole, bang1: string | undefined, wiki: string | undefined, bang2: string | undefined, text: string | undefined, target: string | undefined) => {
    if (wiki !== undefined) {
      const [rawTarget, ...aliasParts] = wiki.split('|');
      const alias = aliasParts.join('|').trim();
      const name = (rawTarget ?? '').split('#')[0]!.split('^')[0]!;
      const hit = index.wiki(name, from);
      if (hit === undefined) return whole;
      if (isText(hit)) {
        const label = alias.length > 0 && alias !== hit.title && alias.length <= LINK_LABEL_MAX_LENGTH ? alias : undefined;
        return formatWikilink({ title: hit.title, ...(label === undefined ? {} : { label }) });
      }
      return attachment(hit, /^\d+(x\d+)?$/.test(alias) ? '' : alias, isImage(hit, bang1 === '!'));
    }
    if (target === undefined || text === undefined) return whole;
    if (SCHEME.test(target) || target.startsWith('#') || target.startsWith('/') || target.startsWith('<')) return whole;
    let decoded = target.split('#')[0]!.split('?')[0]!;
    try { decoded = decodeURIComponent(decoded); } catch { /* keep the raw text */ }
    const path = joinPath(from, decoded.replace(/\\/g, '/'));
    const hit = path === undefined ? undefined : index.exact(path);
    if (hit === undefined) return whole;
    if (isText(hit)) {
      if (bang2 === '!') return whole;
      const label = text.trim().length > 0 && text.trim() !== hit.title && text.trim().length <= LINK_LABEL_MAX_LENGTH ? text.trim() : undefined;
      return formatWikilink({ title: hit.title, ...(label === undefined ? {} : { label }) });
    }
    return attachment(hit, text, isImage(hit, bang2 === '!'));
  });

  const lines = markdown.split('\n');
  let fence: { char: string; length: number } | null = null;
  const out: string[] = [];
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = null;
      out.push(line);
      continue;
    }
    if (marker !== undefined) { fence = { char: marker[0]!, length: marker.length }; out.push(line); continue; }
    if (!line.includes('[')) { out.push(line); continue; }
    // Inline code spans are kept as they are.
    out.push(line.split(/(``[^`]*``|`[^`]*`)/).map((part, i) => (i % 2 === 1 ? part : rewriteLine(part))).join(''));
  }
  return out.join('\n');
}

export function createFolderImporter(overrides: Partial<FolderLimits> = {}): ImporterPlugin {
  const limits: FolderLimits = { ...FOLDER_DEFAULT_LIMITS, ...overrides };

  async function parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
    const index = new Index();
    let textBytes = 0;
    let binaryBytes = 0;

    // Pass 1: read every file once. Notes are held whole (they have to be read before links can be resolved), other files up to the budget.
    for await (const entry of archive.entries()) {
      if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
      const parts = entry.path.split('/');
      const name = parts[parts.length - 1]!;
      if (isHidden(parts)) { for await (const chunk of entry.body()) void chunk; continue; }
      const ext = extOf(name);
      if (TEXT_EXT.has(ext)) {
        const bytes = await readCapped(entry, Math.min(ctx.limits.maxItemBytes, Math.max(0, limits.maxTextBytes - textBytes)));
        if (bytes === null) { ctx.warn({ code: 'item-too-large', sourceId: entry.path }); continue; }
        textBytes += bytes.length;
        index.addText({ path: entry.path, name, stem: stemOf(name), dir: parts.slice(0, -1), markdown: ext !== 'txt', bytes, title: '' });
      } else {
        const bytes = await readCapped(entry, Math.min(limits.maxFileBytes, Math.max(0, limits.maxBinaryBytes - binaryBytes)));
        if (bytes === null) { ctx.warn({ code: 'attachment-too-large', sourceId: entry.path }); continue; }
        binaryBytes += bytes.length;
        index.addBinary({ path: entry.path, name, bytes, sha256: sha256Hex(bytes), mediaType: attachmentMediaType(bytes, null) });
      }
    }

    // Pass 2a: titles (front matter first) so links can name their targets.
    const parsed = new Map<string, { data: ReturnType<typeof parseFrontMatter>['data']; body: string }>();
    for (const file of index.texts.values()) {
      const text = file.bytes.toString('utf8');
      const front = file.markdown ? parseFrontMatter(text) : { data: null, body: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
      const titleValue = front.data?.['title'];
      file.title = cleanTitle(typeof titleValue === 'string' && titleValue.trim().length > 0 ? titleValue : file.stem);
      parsed.set(file.path, front);
      index.addTitle(file);
    }

    // Pass 2b: emit the notes with their links rewritten, then the files nothing referenced.
    const referenced = new Set<string>();
    for (const file of index.texts.values()) {
      if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
      const front = parsed.get(file.path)!;
      const used = new Map<string, BinaryFile>();
      const text = file.markdown ? rewriteLinks(front.body, file.path, index, used) : front.body;
      for (const key of used.keys()) referenced.add(key);
      const meta: Record<string, unknown> = { path: file.path, name: file.name, size: file.bytes.length, sha256: sha256Hex(file.bytes) };
      if (front.data !== null) meta['frontMatter'] = { ...front.data };
      const tags = front.data === null ? [] : [...tagsOf(front.data['tags']), ...tagsOf(front.data['tag']), ...tagsOf(front.data['keywords'])];
      await ctx.emit({
        sourceId: file.path,
        type: 'note',
        title: file.title,
        body: { format: file.markdown ? 'markdown' : 'plain', text },
        tags,
        collectionPath: file.dir,
        sourceMeta: meta,
        attachments: [...used.values()].map((binary) => ({ name: safeFileName(binary.name, 'attachment'), mediaType: binary.mediaType, data: binary.bytes })),
      });
    }
    for (const binary of index.binaries.values()) {
      if (referenced.has(binary.path)) continue;
      const parts = binary.path.split('/');
      await ctx.emit({
        sourceId: binary.path,
        type: 'file',
        title: cleanTitle(binary.name),
        collectionPath: parts.slice(0, -1),
        sourceMeta: { path: binary.path, name: binary.name, size: binary.bytes.length, sha256: binary.sha256 },
        attachments: [{ name: safeFileName(binary.name, 'file'), mediaType: binary.mediaType, data: binary.bytes }],
      });
    }
  }

  return { kind: 'folder-markdown', label: 'Folder of files and Markdown', accepts: ['zip', 'file'], parse };
}

export const folderImporter: ImporterPlugin = createFolderImporter();
