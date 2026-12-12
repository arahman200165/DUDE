/**
 * The `pdf-annotations` Yjs document (32-SS4, Milestone 976, PD-218, PD-226). One document per (item, attachment, source SHA-256); the PDF blob is never part of it and never rewritten.
 *
 * Layout (root types of the `Y.Doc`, outside any rich-text fragment):
 *
 *   annot:<pageIndex>   Y.Map  annotation ID -> nested Y.Map entry, one map per page that has annotations
 *   ink:pg<pageIndex>   Y.Map  the page's strokes, the PD-219 `InkStore` container (annotation ink, in page space; see `types.ts`)
 *   inktext:pg<pageIndex>      the page's handwriting-recognition record, as `@dude-devtools/savesphere-doc` writes it for a note's ink block
 *
 * An entry of `annot:<n>` (every value JSON-safe except `b`, which is a `Y.Text`):
 *
 *   k   string     highlight | underline | strikeout | comment | textbox            (immutable)
 *   q   number[]   markup: the quads, 8 numbers each, in user space                  (immutable)
 *   qt  object     markup: the quote `{ e: exact, p: prefix, s: suffix }`            (immutable)
 *   r   string     comment: the ID of the markup annotation it is attached to       (immutable; absent for a comment on a point)
 *   o   number[2]  comment: its point; textbox: the top-left corner                 (last writer wins)
 *   z   number[2]  textbox: width and height                                        (last writer wins)
 *   fs  number     textbox: font size in points                                     (last writer wins)
 *   c   string     colour `#rrggbb`                                                 (last writer wins; absent means the kind's default)
 *   t   number     created-at, milliseconds                                         (immutable)
 *   b   Y.Text     comment body or text-box text
 *
 * Merging is the stroke store's (PD-219): every annotation is a nested `Y.Map` keyed by ID, so concurrent additions are all kept (the IDs differ), a move or recolour of an annotation another
 * replica deleted is a no-op, a delete wins over a concurrent move, a move and a resize or a recolour of one annotation both survive (separate keys), and two concurrent edits of one text merge
 * as `Y.Text` does. Nothing here depends on the order updates arrive in.
 */
import * as Y from 'yjs';
import { InkStore, INK_LIMITS, measureInkMap, type InkStoreOptions } from '@dude-devtools/savesphere-ink';
import { inkMapName } from '@dude-devtools/savesphere-doc';
import { ANNOTATION_LIMITS, AnnotationInvalidError, AnnotationLimitError, utf8Length } from './limits.js';
import {
  DEFAULT_TEXTBOX_FONT_SIZE,
  isMarkupKind,
  type CommentTarget,
  type LayerAnnotation,
  type MarkupKind,
  type TextBoxRect,
} from './types.js';
import {
  isAnnotationColor,
  isAnnotationId,
  isQuadList,
  isFiniteCoordinate,
  validateAnchor,
  validateAnnotationId,
  validateColor,
  validateFontSize,
  validatePageIndex,
  validatePoint,
  validateSize,
} from './validate.js';

export const ANNOTATION_PAGE_PREFIX = 'annot:';
/** The ink container ID of a page (`ink:pg<n>` in the document, `inktext:pg<n>` for its recognition record). */
export const pageInkContainerId = (pageIndex: number): string => `pg${pageIndex}`;
export const annotationMapName = (pageIndex: number): string => `${ANNOTATION_PAGE_PREFIX}${pageIndex}`;

const PAGE_MAP_RE = /^annot:(0|[1-9][0-9]{0,3})$/;
const INK_PAGE_RE = /^ink:pg(0|[1-9][0-9]{0,3})$/;

function pageOfName(name: string, re: RegExp): number | undefined {
  const m = re.exec(name);
  if (m === null) return undefined;
  const page = Number(m[1]);
  return page <= ANNOTATION_LIMITS.maxPageIndex ? page : undefined;
}

type Entry = Y.Map<unknown>;
type PageMap = Y.Map<Entry>;

/** The pages whose annotation map the document has, ascending. A name that is not a valid page is ignored. */
export function annotationPages(doc: Y.Doc): number[] {
  const pages: number[] = [];
  for (const name of doc.share.keys()) {
    const page = pageOfName(name, PAGE_MAP_RE);
    if (page !== undefined) pages.push(page);
  }
  return pages.sort((a, b) => a - b);
}

/** The pages whose ink container the document has, ascending. */
export function annotationInkPages(doc: Y.Doc): number[] {
  const pages: number[] = [];
  for (const name of doc.share.keys()) {
    const page = pageOfName(name, INK_PAGE_RE);
    if (page !== undefined) pages.push(page);
  }
  return pages.sort((a, b) => a - b);
}

const isEntry = (value: unknown): value is Entry => value instanceof Y.Map;

function textOf(entry: Entry): string {
  const body = entry.get('b');
  return body instanceof Y.Text ? body.toString() : '';
}

function pointOf(value: unknown): [number, number] | undefined {
  return Array.isArray(value) && value.length === 2 && isFiniteCoordinate(value[0]) && isFiniteCoordinate(value[1]) ? [value[0], value[1]] : undefined;
}

function sizeOf(value: unknown): [number, number] | undefined {
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= ANNOTATION_LIMITS.minBoxSize && v <= ANNOTATION_LIMITS.maxBoxSize;
  return Array.isArray(value) && value.length === 2 && ok(value[0]) && ok(value[1]) ? [value[0], value[1]] : undefined;
}

/** Reads one entry; a malformed or unknown entry (a hostile or newer writer) is no annotation. Nothing here writes. */
export function readAnnotation(pageIndex: number, id: string, entry: unknown): LayerAnnotation | undefined {
  if (!isEntry(entry) || !isAnnotationId(id)) return undefined;
  const kind = entry.get('k');
  const colorValue = entry.get('c');
  const createdValue = entry.get('t');
  const base = {
    id,
    pageIndex,
    ...(isAnnotationColor(colorValue) ? { color: colorValue } : {}),
    ...(typeof createdValue === 'number' && Number.isFinite(createdValue) && createdValue >= 0 ? { createdAt: createdValue } : {}),
  };
  if (isMarkupKind(kind)) {
    const flat = entry.get('q');
    const quote = entry.get('qt') as { e?: unknown; p?: unknown; s?: unknown } | undefined;
    if (!Array.isArray(flat) || flat.length === 0 || flat.length % 8 !== 0 || typeof quote !== 'object' || quote === null) return undefined;
    const quads: unknown[] = [];
    for (let i = 0; i < flat.length; i += 8) quads.push(flat.slice(i, i + 8));
    if (!isQuadList(quads)) return undefined;
    try {
      const anchor = validateAnchor({ pageIndex, quads, quote: { exact: quote.e, prefix: quote.p, suffix: quote.s } });
      return { ...base, kind, anchor };
    } catch {
      return undefined;
    }
  }
  if (kind === 'comment') {
    const attached = entry.get('r');
    const point = pointOf(entry.get('o'));
    const target: CommentTarget | undefined = typeof attached === 'string' && isAnnotationId(attached) ? { annotationId: attached } : point !== undefined ? { point } : undefined;
    if (target === undefined) return undefined;
    return { ...base, kind, target, text: textOf(entry).slice(0, ANNOTATION_LIMITS.maxCommentChars) };
  }
  if (kind === 'textbox') {
    const origin = pointOf(entry.get('o'));
    const size = sizeOf(entry.get('z'));
    const fontSize = entry.get('fs');
    if (origin === undefined || size === undefined) return undefined;
    const fs = typeof fontSize === 'number' && Number.isFinite(fontSize) && fontSize >= ANNOTATION_LIMITS.minFontSize && fontSize <= ANNOTATION_LIMITS.maxFontSize ? fontSize : DEFAULT_TEXTBOX_FONT_SIZE;
    return { ...base, kind, rect: { x: origin[0], y: origin[1], width: size[0], height: size[1] }, fontSize: fs, text: textOf(entry).slice(0, ANNOTATION_LIMITS.maxTextBoxChars) };
  }
  return undefined;
}

/** Every annotation of a page, by ID, from the document as it is. Never creates a map. */
export function readPageAnnotations(doc: Y.Doc, pageIndex: number): LayerAnnotation[] {
  const name = annotationMapName(pageIndex);
  if (!doc.share.has(name)) return [];
  const map = doc.getMap<Entry>(name);
  const out: LayerAnnotation[] = [];
  for (const id of [...map.keys()].sort()) {
    const annotation = readAnnotation(pageIndex, id, map.get(id));
    if (annotation !== undefined) out.push(annotation);
  }
  return out;
}

export interface LayerStatus {
  /** Markup, comments and text boxes in all. */
  annotations: number;
  /** The pages with at least one annotation entry, and the entries on the busiest. */
  pages: number;
  maxPageAnnotations: number;
  /** Comment and text-box text in UTF-8 bytes, in all and on the busiest page. */
  textBytes: number;
  maxPageTextBytes: number;
  /** Encoded ink, counted as the ink engine does, across every page. */
  inkBytes: number;
  inkStrokes: number;
  /** A limit is exceeded already, which only a merge can cause. */
  overLimit: boolean;
}

export interface AnnotationLayerOptions {
  /** The origin of every transaction this layer writes, so a `Y.UndoManager` can track exactly the local edits. */
  origin?: unknown;
  /** Names a new annotation (and the extra pieces of a split ink stroke). Randomness stays injected: without it every `add*` needs an explicit `id`. */
  newId?: () => string;
}

export interface MarkupInput {
  kind: MarkupKind;
  anchor: unknown;
  color?: string;
  id?: string;
  createdAt?: number;
}

export interface CommentInput {
  pageIndex: number;
  /** A point on the page, or the ID of a markup annotation of the same page. */
  target: CommentTarget;
  text: string;
  color?: string;
  id?: string;
  createdAt?: number;
}

export interface TextBoxInput {
  pageIndex: number;
  rect: TextBoxRect;
  fontSize?: number;
  text: string;
  color?: string;
  id?: string;
  createdAt?: number;
}

/** Replaces the content of a `Y.Text` with `next` by deleting and inserting only the part that differs, so concurrent edits elsewhere in the text survive. */
export function replaceText(text: Y.Text, next: string): void {
  const current = text.toString();
  if (current === next) return;
  let start = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) start += 1;
  let endCurrent = current.length;
  let endNext = next.length;
  while (endCurrent > start && endNext > start && current[endCurrent - 1] === next[endNext - 1]) {
    endCurrent -= 1;
    endNext -= 1;
  }
  if (endCurrent > start) text.delete(start, endCurrent - start);
  if (endNext > start) text.insert(start, next.slice(start, endNext));
}

/** The editing surface of a `pdf-annotations` document. It holds no state of its own: every call reads and writes the `Y.Doc`, so any number of instances over one document agree. */
export class AnnotationLayer {
  readonly doc: Y.Doc;
  private readonly origin: unknown;
  private readonly newId: (() => string) | undefined;

  constructor(doc: Y.Doc, options: AnnotationLayerOptions = {}) {
    this.doc = doc;
    this.origin = options.origin;
    this.newId = options.newId;
  }

  // ---- reading ---------------------------------------------------------------------------------------------------------------------------------------------

  /** The pages that have annotation entries, ascending. */
  pages(): number[] {
    return annotationPages(this.doc).filter((p) => this.doc.getMap(annotationMapName(p)).size > 0);
  }

  /** The annotations of one page, or of every page, ordered by page and ID. Malformed entries are skipped. Ink is not listed: see `pageInk`. */
  list(pageIndex?: number): LayerAnnotation[] {
    if (pageIndex !== undefined) return readPageAnnotations(this.doc, validatePageIndex(pageIndex));
    return annotationPages(this.doc).flatMap((p) => readPageAnnotations(this.doc, p));
  }

  get(pageIndex: number, id: string): LayerAnnotation | undefined {
    const name = annotationMapName(validatePageIndex(pageIndex));
    return this.doc.share.has(name) ? readAnnotation(pageIndex, id, this.doc.getMap<Entry>(name).get(id)) : undefined;
  }

  /** The live `Y.Text` of a comment or text box, to bind an editor to. Undefined for any other annotation or a missing one. */
  text(pageIndex: number, id: string): Y.Text | undefined {
    const entry = this.entryOf(pageIndex, id);
    const body = entry?.get('b');
    return body instanceof Y.Text ? body : undefined;
  }

  /** Comments attached to a markup annotation that no longer exists (a concurrent delete of the markup won against the new comment). They stay readable and searchable until collected. */
  orphanedComments(): Array<{ pageIndex: number; id: string }> {
    const out: Array<{ pageIndex: number; id: string }> = [];
    for (const page of annotationPages(this.doc)) {
      const map = this.doc.getMap<Entry>(annotationMapName(page));
      for (const id of [...map.keys()].sort()) {
        const entry = map.get(id);
        const attached = isEntry(entry) && entry.get('k') === 'comment' ? entry.get('r') : undefined;
        if (typeof attached === 'string' && !map.has(attached)) out.push({ pageIndex: page, id });
      }
    }
    return out;
  }

  /** The ink container of one page, on the ink engine, in page space. Its limits (4,000 strokes, 3 MiB across the layer) apply. */
  pageInk(pageIndex: number): InkStore {
    const page = validatePageIndex(pageIndex);
    const name = inkMapName(pageInkContainerId(page));
    const options: InkStoreOptions = {
      container: name,
      otherInkBytes: () => this.inkBytesExcept(name),
      ...(this.newId === undefined ? {} : { newId: this.newId }),
      ...(this.origin === undefined ? {} : { origin: this.origin }),
    };
    return new InkStore(this.doc, options);
  }

  /** The pages that hold strokes, ascending. */
  inkPages(): number[] {
    return annotationInkPages(this.doc).filter((p) => this.doc.getMap(inkMapName(pageInkContainerId(p))).size > 0);
  }

  /** The layer against the limits (what a merge can push over). */
  status(): LayerStatus {
    let annotations = 0;
    let pages = 0;
    let maxPageAnnotations = 0;
    let textBytes = 0;
    let maxPageTextBytes = 0;
    for (const page of annotationPages(this.doc)) {
      const map = this.doc.getMap<Entry>(annotationMapName(page));
      if (map.size === 0) continue;
      let pageText = 0;
      map.forEach((entry) => {
        const body = isEntry(entry) ? entry.get('b') : undefined;
        if (body instanceof Y.Text) pageText += utf8Length(body.toString());
      });
      pages += 1;
      annotations += map.size;
      maxPageAnnotations = Math.max(maxPageAnnotations, map.size);
      textBytes += pageText;
      maxPageTextBytes = Math.max(maxPageTextBytes, pageText);
    }
    let inkBytes = 0;
    let inkStrokes = 0;
    let inkOver = false;
    for (const page of annotationInkPages(this.doc)) {
      const usage = measureInkMap(this.doc.getMap<Y.Map<unknown>>(inkMapName(pageInkContainerId(page))));
      inkBytes += usage.bytes;
      inkStrokes += usage.strokes;
      if (usage.strokes > INK_LIMITS.maxStrokesPerContainer) inkOver = true;
    }
    const overLimit =
      annotations > ANNOTATION_LIMITS.maxAnnotationsPerDoc ||
      maxPageAnnotations > ANNOTATION_LIMITS.maxAnnotationsPerPage ||
      textBytes > ANNOTATION_LIMITS.maxTextBytesPerDoc ||
      maxPageTextBytes > ANNOTATION_LIMITS.maxTextBytesPerPage ||
      inkBytes > INK_LIMITS.maxInkBytesPerNote ||
      inkOver;
    return { annotations, pages, maxPageAnnotations, textBytes, maxPageTextBytes, inkBytes, inkStrokes, overLimit };
  }

  // ---- writing ---------------------------------------------------------------------------------------------------------------------------------------------

  /** Adds a highlight, underline or strike-out. Returns its ID. Throws `AnnotationInvalidError` for a bad anchor, colour or ID and `AnnotationLimitError` at a limit. */
  addMarkup(input: MarkupInput): string {
    if (!isMarkupKind(input.kind)) throw new AnnotationInvalidError('A markup annotation is a highlight, an underline or a strike-out.');
    const anchor = validateAnchor(input.anchor);
    const id = this.idFor(input.id);
    this.checkRoom(anchor.pageIndex, id, 0);
    const entry = new Y.Map<unknown>();
    entry.set('k', input.kind);
    entry.set('q', anchor.quads.flat());
    entry.set('qt', { e: anchor.quote.exact, p: anchor.quote.prefix, s: anchor.quote.suffix });
    this.decorate(entry, input);
    this.put(anchor.pageIndex, id, entry);
    return id;
  }

  /** Adds a sticky note on a point of the page or attached to a markup annotation of the same page. */
  addComment(input: CommentInput): string {
    const pageIndex = validatePageIndex(input.pageIndex);
    if (typeof input.text !== 'string' || input.text.length > ANNOTATION_LIMITS.maxCommentChars) {
      throw new AnnotationInvalidError(`A comment is at most ${ANNOTATION_LIMITS.maxCommentChars} characters.`);
    }
    const id = this.idFor(input.id);
    this.checkRoom(pageIndex, id, utf8Length(input.text));
    const entry = new Y.Map<unknown>();
    entry.set('k', 'comment');
    if ('annotationId' in input.target) {
      const target = validateAnnotationId(input.target.annotationId);
      const host = this.entryOf(pageIndex, target);
      if (host === undefined || !isMarkupKind(host.get('k'))) throw new AnnotationInvalidError('A comment attaches to a markup annotation of the same page.');
      entry.set('r', target);
      // The viewer places an attached comment at its markup, but the note needs a point of its own for the export and for a markup that is later gone.
      entry.set('o', pointOfMarkup(host) ?? [0, 0]);
    } else entry.set('o', validatePoint(input.target.point));
    this.decorate(entry, input);
    entry.set('b', new Y.Text(input.text));
    this.put(pageIndex, id, entry);
    return id;
  }

  /** Adds a text box (how the owner fills a non-interactive form). */
  addTextBox(input: TextBoxInput): string {
    const pageIndex = validatePageIndex(input.pageIndex);
    if (typeof input.text !== 'string' || input.text.length > ANNOTATION_LIMITS.maxTextBoxChars) {
      throw new AnnotationInvalidError(`A text box holds at most ${ANNOTATION_LIMITS.maxTextBoxChars} characters.`);
    }
    const origin = validatePoint([input.rect.x, input.rect.y]);
    const size = validateSize([input.rect.width, input.rect.height]);
    const fontSize = validateFontSize(input.fontSize ?? DEFAULT_TEXTBOX_FONT_SIZE);
    const id = this.idFor(input.id);
    this.checkRoom(pageIndex, id, utf8Length(input.text));
    const entry = new Y.Map<unknown>();
    entry.set('k', 'textbox');
    entry.set('o', origin);
    entry.set('z', size);
    entry.set('fs', fontSize);
    this.decorate(entry, input);
    entry.set('b', new Y.Text(input.text));
    this.put(pageIndex, id, entry);
    return id;
  }

  /** Moves a comment's point or a text box's corner. False (and nothing written) when the annotation is gone or is a markup. A move of an annotation another replica deleted is a no-op by construction. */
  move(pageIndex: number, id: string, to: [number, number]): boolean {
    const point = validatePoint(to);
    const entry = this.entryOf(pageIndex, id);
    const kind = entry?.get('k');
    if (entry === undefined || (kind !== 'comment' && kind !== 'textbox')) return false;
    this.doc.transact(() => entry.set('o', point), this.origin);
    return true;
  }

  resizeTextBox(pageIndex: number, id: string, size: [number, number]): boolean {
    const next = validateSize(size);
    const entry = this.entryOf(pageIndex, id);
    if (entry === undefined || entry.get('k') !== 'textbox') return false;
    this.doc.transact(() => entry.set('z', next), this.origin);
    return true;
  }

  setFontSize(pageIndex: number, id: string, fontSize: number): boolean {
    const next = validateFontSize(fontSize);
    const entry = this.entryOf(pageIndex, id);
    if (entry === undefined || entry.get('k') !== 'textbox') return false;
    this.doc.transact(() => entry.set('fs', next), this.origin);
    return true;
  }

  /** Recolours any annotation. */
  setColor(pageIndex: number, id: string, color: string): boolean {
    const next = validateColor(color);
    const entry = this.entryOf(pageIndex, id);
    if (entry === undefined) return false;
    this.doc.transact(() => entry.set('c', next), this.origin);
    return true;
  }

  /** Sets the text of a comment or text box, writing only the part that changed. For a live editor bind to `text()` instead. Throws at the text limits. */
  setText(pageIndex: number, id: string, next: string): boolean {
    const entry = this.entryOf(pageIndex, id);
    const kind = entry?.get('k');
    const body = entry?.get('b');
    if (entry === undefined || !(body instanceof Y.Text) || (kind !== 'comment' && kind !== 'textbox')) return false;
    const cap = kind === 'comment' ? ANNOTATION_LIMITS.maxCommentChars : ANNOTATION_LIMITS.maxTextBoxChars;
    if (typeof next !== 'string' || next.length > cap) throw new AnnotationInvalidError(`This text is at most ${cap} characters.`);
    this.checkText(pageIndex, utf8Length(next) - utf8Length(body.toString()));
    this.doc.transact(() => replaceText(body, next), this.origin);
    return true;
  }

  /** Deletes an annotation. Comments attached to a markup annotation go with it, in the same transaction. False when it does not exist. */
  delete(pageIndex: number, id: string): boolean {
    const name = annotationMapName(validatePageIndex(pageIndex));
    if (!this.doc.share.has(name)) return false;
    const map = this.doc.getMap<Entry>(name);
    if (!map.has(id)) return false;
    this.doc.transact(() => {
      const gone = [id];
      if (isMarkupKind(this.entryOf(pageIndex, id)?.get('k'))) {
        for (const [otherId, entry] of map) if (isEntry(entry) && entry.get('k') === 'comment' && entry.get('r') === id) gone.push(otherId);
      }
      for (const target of gone) map.delete(target);
    }, this.origin);
    return true;
  }

  /** Deletes the orphaned comments (see `orphanedComments`) in one transaction. Returns how many. */
  collectOrphanedComments(): number {
    const orphans = this.orphanedComments();
    if (orphans.length === 0) return 0;
    this.doc.transact(() => {
      for (const { pageIndex, id } of orphans) this.doc.getMap<Entry>(annotationMapName(pageIndex)).delete(id);
    }, this.origin);
    return orphans.length;
  }

  // ---- internals -------------------------------------------------------------------------------------------------------------------------------------------

  private entryOf(pageIndex: number, id: string): Entry | undefined {
    const name = annotationMapName(validatePageIndex(pageIndex));
    if (!this.doc.share.has(name)) return undefined;
    const entry = this.doc.getMap<Entry>(name).get(id);
    return isEntry(entry) ? entry : undefined;
  }

  private idFor(given: string | undefined): string {
    if (given !== undefined) return validateAnnotationId(given);
    if (this.newId === undefined) throw new AnnotationInvalidError('Give the annotation an id, or give the layer a newId.');
    return validateAnnotationId(this.newId());
  }

  private decorate(entry: Entry, input: { color?: string | undefined; createdAt?: number | undefined }): void {
    if (input.color !== undefined) entry.set('c', validateColor(input.color));
    if (input.createdAt !== undefined) {
      if (typeof input.createdAt !== 'number' || !Number.isFinite(input.createdAt) || input.createdAt < 0) throw new AnnotationInvalidError('createdAt must be a non-negative number of milliseconds.');
      entry.set('t', Math.round(input.createdAt));
    }
  }

  private put(pageIndex: number, id: string, entry: Entry): void {
    this.doc.transact(() => this.doc.getMap<Entry>(annotationMapName(pageIndex)).set(id, entry), this.origin);
  }

  /** The counts and text bytes before an addition of `addedBytes` of text. */
  private checkRoom(pageIndex: number, id: string, addedBytes: number): void {
    const name = annotationMapName(pageIndex);
    if (this.doc.share.has(name) && this.doc.getMap<Entry>(name).has(id)) throw new AnnotationInvalidError('An annotation with this id exists on the page.');
    const status = this.status();
    const onPage = this.doc.share.has(name) ? this.doc.getMap<Entry>(name).size : 0;
    if (onPage + 1 > ANNOTATION_LIMITS.maxAnnotationsPerPage) throw new AnnotationLimitError('page-count', `A page holds at most ${ANNOTATION_LIMITS.maxAnnotationsPerPage} annotations.`);
    if (status.annotations + 1 > ANNOTATION_LIMITS.maxAnnotationsPerDoc) throw new AnnotationLimitError('doc-count', `A layer holds at most ${ANNOTATION_LIMITS.maxAnnotationsPerDoc} annotations.`);
    this.checkText(pageIndex, addedBytes, status);
  }

  private checkText(pageIndex: number, addedBytes: number, status: LayerStatus = this.status()): void {
    if (addedBytes <= 0) return;
    if (this.pageTextBytes(pageIndex) + addedBytes > ANNOTATION_LIMITS.maxTextBytesPerPage) {
      throw new AnnotationLimitError('page-text-bytes', `The text on a page is limited to ${ANNOTATION_LIMITS.maxTextBytesPerPage} bytes.`);
    }
    if (status.textBytes + addedBytes > ANNOTATION_LIMITS.maxTextBytesPerDoc) throw new AnnotationLimitError('doc-text-bytes', `The text of a layer is limited to ${ANNOTATION_LIMITS.maxTextBytesPerDoc} bytes.`);
  }

  private pageTextBytes(pageIndex: number): number {
    const name = annotationMapName(pageIndex);
    if (!this.doc.share.has(name)) return 0;
    let bytes = 0;
    this.doc.getMap<Entry>(name).forEach((entry) => {
      const body = isEntry(entry) ? entry.get('b') : undefined;
      if (body instanceof Y.Text) bytes += utf8Length(body.toString());
    });
    return bytes;
  }

  private inkBytesExcept(name: string): number {
    let bytes = 0;
    for (const page of annotationInkPages(this.doc)) {
      const other = inkMapName(pageInkContainerId(page));
      if (other !== name) bytes += measureInkMap(this.doc.getMap<Y.Map<unknown>>(other)).bytes;
    }
    return bytes;
  }
}

/** The first corner of a markup annotation's first quad (where an attached comment's icon sits). */
function pointOfMarkup(entry: Entry): [number, number] | undefined {
  const flat = entry.get('q');
  return Array.isArray(flat) && isFiniteCoordinate(flat[0]) && isFiniteCoordinate(flat[1]) ? [flat[0], flat[1]] : undefined;
}
