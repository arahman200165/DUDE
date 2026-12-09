import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { ArchiveRefusedError } from '../../import-archive.js';
import type { ImportArchive } from '../../import-archive.js';
import type { ImporterContext, ImporterPlugin } from '../../importer-types.js';
import { attachmentMediaType, cleanTitle, extensionOf, safeFileName, sha256Hex } from '../import-text.js';
import { enmlToMarkdown } from './enml.js';
import type { EnmlResource } from './enml.js';

/**
 * The Evernote ENEX importer (32-SS3, Milestone 914, PD-197, PD-182). ENEX is one XML file per notebook (`<en-export>` with `<note>` children); an upload is one `.enex` file or a ZIP of several.
 *
 * - **Streaming and safe.** The file is fed to `saxes` (a streaming XML parser, ISC, no dependency but `xmlchars`) in slices, one note at a time, and a note is emitted as soon as it closes. `saxes` does not
 *   expand declared entities and fails on an undefined one; here any parser error, a DOCTYPE with an internal subset (`<!DOCTYPE x [ ... ]>`, the carrier of entity bombs and external entities),
 *   a root that is not `en-export`, an element nested deeper than 12 levels, or a single text node over `maxTextChars` ends the parse as `parse-failed`: nothing from the file is in the failure. Only the
 *   fields an importer needs are kept (a `<recognition>` block, which can be large, is never read), every field has a size cap, a note over `maxNoteResourceBytes` of attachments drops the excess
 *   attachments with a warning and a note whose ENML is over `maxEnmlChars` is not converted (it is staged with its title and attachments and the warning `content-refused`).
 * - **Content.** ENML becomes Markdown through the allowlist converter (`enml.ts`): tasks, `[image: name](<attachment link>)` links, a placeholder for encrypted blocks.
 * - **Resources** are decoded incrementally (the base64 text is never kept whole), their type comes from the magic bytes (`attachmentMediaType`), and `en-media` finds them by the MD5 of the bytes.
 * - **Source id** is the note's `<guid>` when the file has one (Evernote's own export has none) and otherwise a hash of the title and created time, so a re-export of an EDITED note is a new version of the
 *   same item and not a new item; two notes with the same title and time get a numeric suffix in file order.
 * - **Placement.** Each notebook (the file's name) is a collection under the run's; a file in a folder of the ZIP keeps that folder's name as `stack` in `source_meta`. Tags are the note's tags.
 */
export interface EnexLimits {
  /** Characters in one text node (the parser holds a node whole): over it the parse fails. */
  maxTextChars: number;
  /** Characters of one note's ENML. */
  maxEnmlChars: number;
  /** Bytes of one resource. */
  maxResourceBytes: number;
  /** Bytes of all resources of one note. */
  maxNoteResourceBytes: number;
}

export const ENEX_DEFAULT_LIMITS: Readonly<EnexLimits> = {
  maxTextChars: 160 * 1024 * 1024,
  maxEnmlChars: 5 * 1024 * 1024,
  maxResourceBytes: 128 * 1024 * 1024,
  maxNoteResourceBytes: 256 * 1024 * 1024,
};

const SLICE_CHARS = 64 * 1024;
const DEPTH_MAX = 12;
const FIELD_MAX = 1000;
const TITLE_FIELD_MAX = 2000;
const TAGS_PER_NOTE_MAX = 200;
const NOTE_ATTRIBUTE_FIELDS = new Set(['author', 'source', 'source-url', 'source-application', 'subject-date', 'place-name', 'latitude', 'longitude', 'altitude', 'content-class']);
const NOTE_FIELDS = new Set(['title', 'created', 'updated', 'guid', 'tag', 'content']);
const RESOURCE_FIELDS = new Set(['data', 'mime', 'file-name']);

interface RawResource { data: Buffer | null; mime: string; fileName: string; tooLarge: boolean }

interface RawNote {
  fields: Map<string, string>;
  tags: string[];
  attributes: Map<string, string>;
  resources: RawResource[];
  noteResourceBytes: number;
  contentTooLarge: boolean;
  warnings: Set<string>;
}

/** A fatal problem with the file as XML. Carries no text from the file. */
export class EnexFormatError extends Error {
  constructor() {
    super('The file is not valid ENEX.');
    this.name = 'EnexFormatError';
  }
}

function isoOfEnexDate(value: string | undefined): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec((value ?? '').trim());
  if (match === null) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

const clip = (value: string | undefined, max: number): string => (value ?? '').trim().slice(0, max);

/** The notebook and stack of an archive path: `Stack/Notebook.enex` is stack `Stack`, notebook `Notebook`; a plain file's name only gives the notebook. */
function placementOf(entryPath: string): { notebook: string | null; stack: string | null } {
  const parts = entryPath.split('/');
  const file = parts.pop() ?? '';
  const stem = file.replace(/\.(enex|xml)$/i, '');
  const stack = parts.length > 0 ? parts[parts.length - 1]! : null;
  // A single uploaded file whose name is not a safe path was presented as `file`: it names no notebook.
  return { notebook: stem.length > 0 && stem !== 'file' ? stem : null, stack };
}

export function createEnexImporter(overrides: Partial<EnexLimits> = {}): ImporterPlugin {
  const limits: EnexLimits = { ...ENEX_DEFAULT_LIMITS, ...overrides };

  /** Parses one ENEX stream, calling `onNote` (awaited) for each completed note, in order. */
  async function parseStream(body: AsyncIterable<Uint8Array>, onNote: (note: RawNote) => Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    const parser = new SaxesParser({ xmlns: false, position: false });
    const queue: RawNote[] = [];
    let failed = false;
    const stack: string[] = [];
    let note: RawNote | null = null;
    let resource: RawResource | null = null;
    let chunks: Buffer[] = [];
    let resourceBytes = 0;
    let carry = '';
    let field: string | null = null;
    let fieldText = '';
    /** Elements nested inside a field that holds text (raw XML where CDATA was expected): ignored. */
    let ignoreDepth = 0;
    let sawRoot = false;

    const fail = (): never => { failed = true; throw new EnexFormatError(); };
    parser.on('error', () => { failed = true; });
    parser.on('doctype', (text) => { if (text.includes('[') || /<!ENTITY/i.test(text)) failed = true; });

    const flushCarry = (): void => {
      if (carry.length > 0 && resource !== null) {
        const bytes = Buffer.from(carry, 'base64');
        resourceBytes += bytes.length;
        if (resourceBytes <= limits.maxResourceBytes) chunks.push(bytes);
      }
      carry = '';
    };

    parser.on('opentag', (tag) => {
      if (failed) return;
      stack.push(tag.name);
      if (stack.length > DEPTH_MAX) { failed = true; return; }
      if (ignoreDepth > 0 || field === 'content') { ignoreDepth += 1; return; }
      const depth = stack.length;
      const name = tag.name;
      if (depth === 1) {
        if (name !== 'en-export') failed = true;
        sawRoot = true;
        return;
      }
      if (depth === 2 && name === 'note') {
        note = { fields: new Map(), tags: [], attributes: new Map(), resources: [], noteResourceBytes: 0, contentTooLarge: false, warnings: new Set() };
        return;
      }
      if (note === null) return;
      if (depth === 3 && name === 'resource') {
        resource = { data: null, mime: '', fileName: '', tooLarge: false };
        chunks = [];
        resourceBytes = 0;
        carry = '';
        return;
      }
      if (resource !== null) {
        const parent = stack[depth - 2];
        if ((depth === 4 && RESOURCE_FIELDS.has(name) && parent === 'resource') || (depth === 5 && name === 'file-name' && parent === 'resource-attributes')) {
          field = `resource:${name}`;
          fieldText = '';
        }
        return;
      }
      if (depth === 3 && NOTE_FIELDS.has(name)) { field = name; fieldText = ''; return; }
      if (depth === 4 && stack[2] === 'note-attributes' && NOTE_ATTRIBUTE_FIELDS.has(name)) { field = `attr:${name}`; fieldText = ''; }
    });

    const onText = (text: string): void => {
      if (text.length > limits.maxTextChars) { failed = true; return; }
      if (failed || field === null || ignoreDepth > 0 || note === null) return;
      if (field === 'resource:data') {
        if (resource === null || resource.tooLarge) return;
        const compact = (carry + text).replace(/\s+/g, '');
        const usable = compact.length - (compact.length % 4);
        carry = compact.slice(usable);
        if (usable > 0) {
          const bytes = Buffer.from(compact.slice(0, usable), 'base64');
          resourceBytes += bytes.length;
          if (resourceBytes > limits.maxResourceBytes || note.noteResourceBytes + resourceBytes > limits.maxNoteResourceBytes) { resource.tooLarge = true; chunks = []; carry = ''; return; }
          chunks.push(bytes);
        }
        return;
      }
      if (field === 'content') {
        if (note.contentTooLarge) return;
        if (fieldText.length + text.length > limits.maxEnmlChars) { note.contentTooLarge = true; fieldText = ''; return; }
        fieldText += text;
        return;
      }
      if (fieldText.length < TITLE_FIELD_MAX) fieldText += text;
    };
    parser.on('text', onText);
    parser.on('cdata', onText);

    parser.on('closetag', (tag) => {
      if (failed) return;
      const name = stack.pop();
      if (name === undefined || name !== tag.name) { failed = true; return; }
      if (ignoreDepth > 0) { ignoreDepth -= 1; return; }
      const depth = stack.length + 1;
      if (field !== null && (name === field || field === `resource:${name}` || field === `attr:${name}`)) {
        if (note !== null) {
          if (field === 'resource:data') {
            flushCarry();
          } else if (resource !== null && field.startsWith('resource:')) {
            if (field === 'resource:mime') resource.mime = clip(fieldText, 120);
            else if (field === 'resource:file-name') resource.fileName = clip(fieldText, 300);
          } else if (field.startsWith('attr:')) {
            note.attributes.set(field.slice(5), clip(fieldText, FIELD_MAX));
          } else if (field === 'tag') {
            if (note.tags.length < TAGS_PER_NOTE_MAX && fieldText.trim().length > 0) note.tags.push(clip(fieldText, 200));
          } else if (field === 'content') {
            note.fields.set('content', note.contentTooLarge ? '' : fieldText);
          } else {
            note.fields.set(field, clip(fieldText, TITLE_FIELD_MAX));
          }
        }
        field = null;
        fieldText = '';
        return;
      }
      if (depth === 3 && name === 'resource' && note !== null && resource !== null) {
        const done: RawResource = resource;
        if (done.tooLarge) {
          note.warnings.add('attachment-too-large');
        } else {
          done.data = Buffer.concat(chunks, resourceBytes);
          note.noteResourceBytes += done.data.length;
          note.resources.push(done);
        }
        resource = null;
        chunks = [];
        resourceBytes = 0;
        return;
      }
      if (depth === 2 && name === 'note' && note !== null) {
        queue.push(note);
        note = null;
      }
    });

    const decoder = new TextDecoder('utf-8', { fatal: false });
    const feed = async (text: string): Promise<void> => {
      for (let at = 0; at < text.length; at += SLICE_CHARS) {
        if (signal?.aborted === true) throw new Error('The parse was cancelled.');
        let slice = text.slice(at, at + SLICE_CHARS);
        // Never cut a surrogate pair between two writes.
        if (at + SLICE_CHARS < text.length && /[\ud800-\udbff]$/.test(slice)) slice = text.slice(at, at + SLICE_CHARS + 1);
        try { parser.write(slice); } catch { fail(); }
        if (failed) fail();
        const pending = (parser as unknown as { text?: string }).text;
        if (typeof pending === 'string' && pending.length > limits.maxTextChars) fail();
        while (queue.length > 0) await onNote(queue.shift()!);
      }
    };

    let started = false;
    for await (const chunk of body) {
      const text = decoder.decode(chunk, { stream: true });
      if (!started) { started = true; if (text.charCodeAt(0) === 0xfeff) { await feed(text.slice(1)); continue; } }
      await feed(text);
    }
    await feed(decoder.decode());
    try { parser.close(); } catch { fail(); }
    if (failed || !sawRoot) fail();
    while (queue.length > 0) await onNote(queue.shift()!);
  }

  async function parse(archive: ImportArchive, ctx: ImporterContext): Promise<void> {
    const seenIds = new Map<string, number>();
    for await (const entry of archive.entries()) {
      if (ctx.signal?.aborted === true) throw new Error('The parse was cancelled.');
      const name = entry.path.split('/').pop() ?? '';
      const isEnex = /\.(enex|xml)$/i.test(name) || archive.kind === 'file';
      if (!isEnex || name.startsWith('.')) {
        if (!name.startsWith('.')) ctx.warn({ code: 'entry-skipped', sourceId: entry.path });
        for await (const chunk of entry.body()) void chunk;
        continue;
      }
      const { notebook, stack } = placementOf(entry.path);
      const collectionPath = [...(stack === null ? [] : [stack]), ...(notebook === null ? [] : [notebook])];
      try {
        await parseStream(entry.body(), (note) => emitNote(note, ctx, seenIds, { notebook, stack, collectionPath }), ctx.signal);
      } catch (error) {
        if (error instanceof ArchiveRefusedError) throw error;
        throw error instanceof EnexFormatError ? error : new EnexFormatError();
      }
    }
  }

  async function emitNote(note: RawNote, ctx: ImporterContext, seenIds: Map<string, number>, place: { notebook: string | null; stack: string | null; collectionPath: string[] }): Promise<void> {
    const rawTitle = note.fields.get('title') ?? '';
    const created = note.fields.get('created') ?? '';
    const guid = clip(note.fields.get('guid'), 200);
    let sourceId = guid.length > 0 ? `guid:${guid}` : `h:${createHash('sha256').update(`${rawTitle}\u0000${created}`).digest('hex').slice(0, 32)}`;
    const times = (seenIds.get(sourceId) ?? 0) + 1;
    seenIds.set(sourceId, times);
    if (times > 1) sourceId = `${sourceId}-${times}`;

    const byHash = new Map<string, EnmlResource>();
    const attachments: Array<{ name: string; mediaType: string; data: Uint8Array }> = [];
    for (const [index, raw] of note.resources.entries()) {
      const data = raw.data ?? Buffer.alloc(0);
      if (data.length === 0) continue;
      const mediaType = attachmentMediaType(data, raw.mime);
      const base = safeFileName(raw.fileName, `attachment-${index + 1}`);
      const name = /\.[A-Za-z0-9]{1,8}$/.test(base) ? base : `${base}${extensionOf(mediaType)}`;
      const md5 = createHash('md5').update(data).digest('hex');
      if (!byHash.has(md5)) byHash.set(md5, { md5, sha256: sha256Hex(data), name, image: mediaType.startsWith('image/') });
      attachments.push({ name, mediaType, data });
    }

    let markdown = '';
    const content = note.fields.get('content') ?? '';
    if (note.contentTooLarge) {
      ctx.warn({ code: 'content-refused', sourceId });
    } else if (content.length > 0) {
      const converted = await enmlToMarkdown(content, byHash);
      if (converted === null) ctx.warn({ code: 'content-refused', sourceId });
      else {
        markdown = converted.markdown;
        for (const code of converted.warnings) ctx.warn({ code, sourceId });
      }
    }
    for (const code of note.warnings) ctx.warn({ code, sourceId });

    const sourceUrl = note.attributes.get('source-url') ?? '';
    if (/^https?:\/\/[^\s<>()]+$/i.test(sourceUrl) && sourceUrl.length <= 2000) markdown = `${markdown}${markdown.length > 0 ? '\n\n' : ''}Source: <${sourceUrl}>`;

    const meta: Record<string, unknown> = {};
    const put = (key: string, value: string | null | undefined): void => { if (value !== null && value !== undefined && value.length > 0) meta[key] = value; };
    put('notebook', place.notebook);
    put('stack', place.stack);
    put('created', isoOfEnexDate(created));
    put('updated', isoOfEnexDate(note.fields.get('updated')));
    put('author', note.attributes.get('author'));
    put('source', note.attributes.get('source'));
    put('sourceUrl', sourceUrl);
    put('sourceApplication', note.attributes.get('source-application'));
    put('subjectDate', isoOfEnexDate(note.attributes.get('subject-date')) ?? note.attributes.get('subject-date'));
    put('placeName', note.attributes.get('place-name'));
    put('latitude', note.attributes.get('latitude'));
    put('longitude', note.attributes.get('longitude'));
    put('contentClass', note.attributes.get('content-class'));
    if (guid.length > 0) meta['guid'] = guid;

    await ctx.emit({
      sourceId,
      type: 'note',
      title: cleanTitle(rawTitle),
      body: { format: 'markdown', text: markdown },
      tags: note.tags,
      collectionPath: place.collectionPath,
      sourceMeta: meta,
      attachments,
    });
  }

  return { kind: 'evernote-enex', label: 'Evernote', accepts: ['zip', 'file'], parse };
}

export const enexImporter: ImporterPlugin = createEnexImporter();
