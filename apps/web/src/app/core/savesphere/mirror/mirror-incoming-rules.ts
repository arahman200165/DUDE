import {
  decideMirrorMerge, frontMatterToOps, mirrorAttachmentCandidatePaths, mirrorFoldKey, mirrorPathsToBlobLinks, mirrorPathsToInkLinks, normalizeMirrorText, parseMirrorFileName, parseMirrorFrontMatter, sanitizeSegment, splitMirrorFile,
} from '@dude-devtools/savesphere';
import type { MirrorMergeFn, MirrorNotebookRef } from '@dude-devtools/savesphere';
import type { DesktopMirrorIncomingEvent, DesktopMirrorIncomingRefusal } from '@dude-devtools/contracts/shared/models/platform-bridge.model';

/**
 * What an incoming change to a mirror file means (32-SS3, Milestone 920, PD-195 "Incoming" and "Deletes and conflicts"). Pure: no Angular, no Yjs, no bridge, no clock. `planIncoming` takes the event main
 * saw and what the replica says about the item, and returns ONE plan; the runner (`mirror-incoming.ts`) executes it. Nothing here writes a file or sends a sentence: the plan is data.
 *
 *  - **Changed or renamed file**: the front matter is split off and read (`parseMirrorFrontMatter`); the body goes through `decideMirrorMerge(lastWritten, document, file)`. `unchanged` and `doc-only` apply
 *    nothing to the document; `file-only` and `merged` apply the new Markdown as a minimal forward edit that keeps block IDs; a `conflict` applies NOTHING (not the body, not the metadata) and the
 *    item keeps the document side. With no merge base (an old journal row, a body over the size rule) the file is applied only when it already equals the document, else it is a conflict.
 *  - **Front matter** becomes metadata operations (`frontMatterToOps`: title, tags, notebooks; the read-only keys are ignored). A block this reader refuses (`ok: false`: anchors, aliases, tags, too large,
 *    duplicate keys) applies the BODY only, is not carried forward as the raw block and is reported as `front-matter-refused`.
 *  - **Ink and images** (Milestone 969, PD-223): an exported `![ink](<file stem>.ink/<id>.svg) ^id` or `![alt](href) ^id` line is an opaque line. The links into the file's own `.ink` folder are put back to the document form before the merge,
 *    so an untouched line is untouched; an edit inside such a line never reaches the document (`applyMarkdownEdit` and `mergeText3` keep the node), and the SVG files themselves are never read (main skips them).
 *  - **Block IDs**: a trailing ` ^id` is read only for a file that carries a `savesphere_id` (a file of our own mirror, or a copy of one); the id suffix of any other Markdown stays literal text.
 *  - **New file**: a new note whose notebook membership is the folders above the file (matched by the same sanitized names the layout wrote) plus the notebooks its front matter names.
 *  - **Deleted file**: the item goes to the SaveSphere trash (recoverable). A file that comes back for an item that went to the trash because its file was deleted (or to the Recycle Bin) restores the item.
 */

export interface IncomingEventInput
  extends Pick<DesktopMirrorIncomingEvent, 'kind' | 'path' | 'oldPath' | 'itemId' | 'journalState' | 'fileText' | 'baseBody'> {}
export interface IncomingItem { readonly id: string; readonly type: string; readonly title: string; readonly tags: readonly string[]; readonly collectionIds: readonly string[]; readonly trashed: boolean; readonly revision?: number }
export interface IncomingCollection { readonly id: string; readonly name: string; readonly parentId: string | null; readonly kind: string; readonly trashed: boolean }
export interface IncomingAttachment { readonly sha256: string; readonly name: string }
export interface IncomingContext {
  readonly item: IncomingItem | null;
  /** The document's Markdown now (`noteToMarkdown`, no front matter); null for an event that needs none. */
  readonly docBody: string | null;
  readonly collections: readonly IncomingCollection[];
  readonly attachments: readonly IncomingAttachment[];
  /** `mergeText3` of `@dude-devtools/sync`. */
  readonly mergeText: MirrorMergeFn;
}

export interface MetadataPatch { title?: string; tags?: string[]; collectionIds?: string[] }
/** Things worth saying that do not stop the change; counted by the runner, never echoed. */
export type IncomingNote = 'front-matter-refused' | 'notebook-unresolved' | 'notebook-ambiguous' | 'id-mismatch' | 'read-only-edited' | 'folder-unresolved' | 'no-merge-base';

export type IncomingPlan =
  | { readonly kind: 'ignore'; readonly reason: 'no-item' | 'item-trashed' | 'no-text' }
  | { readonly kind: 'refuse'; readonly reason: DesktopMirrorIncomingRefusal }
  | { readonly kind: 'trash'; readonly itemId: string; readonly alreadyTrashed: boolean }
  | { readonly kind: 'conflict'; readonly itemId: string; readonly blocks: readonly number[] }
  | {
    readonly kind: 'apply'; readonly itemId: string; readonly restore: boolean; readonly decision: 'unchanged' | 'doc-only' | 'file-only' | 'merged';
    /** The Markdown to apply to the document as a forward edit, or null when the document stays as it is. */
    readonly newBody: string | null; readonly trustBlockIds: boolean; readonly patch: MetadataPatch | null;
    /** The file's body in the document's own form (blob links): the next merge base. */
    readonly base: string; readonly frontMatterRaw: string | null; readonly warning: 'front-matter-refused' | null; readonly notes: readonly IncomingNote[];
  }
  | {
    readonly kind: 'create'; readonly title: string; readonly tags: readonly string[]; readonly collectionIds: readonly string[]; readonly body: string; readonly trustBlockIds: boolean;
    readonly base: string; readonly frontMatterRaw: null; readonly warning: 'front-matter-refused' | null; readonly notes: readonly IncomingNote[];
  };

export const INCOMING_TITLE_MAX = 300;
const MIRRORED_TYPES: ReadonlySet<string> = new Set(['note', 'bookmark']);

/** The Markdown file name without its extension and the mirror's ` [id]` suffix: the title of a new item that has none in its front matter. */
export function titleFromFileName(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const parsed = parseMirrorFileName(name);
  const stem = parsed !== null ? parsed.title : name.replace(/\.md$/i, '');
  const title = stem.normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, INCOMING_TITLE_MAX);
  return title.length === 0 ? 'Untitled' : title;
}

/** The first Markdown heading of a body, or null. */
const firstHeading = (body: string): string | null => {
  const m = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(body);
  const text = m === null ? '' : m[1]!.replace(/[*_`]/g, '').trim();
  return text.length === 0 ? null : text.slice(0, INCOMING_TITLE_MAX);
};

/**
 * The notebook a file's folders stand for: each folder above the file is matched, level by level, to a notebook (not trashed) whose sanitized name is that folder (case-insensitive, as the file system is).
 * A folder that matches no notebook, or more than one, ends the walk: the file is then unfiled (`unresolved`). The notebook returned is the deepest one matched (membership is the leaf).
 */
export function notebookForFolders(path: string, collections: readonly IncomingCollection[]): { readonly id: string | null; readonly unresolved: boolean } {
  const folders = path.split('/').slice(0, -1);
  let parent: string | null = null;
  let found: string | null = null;
  for (const folder of folders) {
    const key = mirrorFoldKey(folder);
    const matches = collections.filter((c) => c.kind === 'notebook' && !c.trashed && c.parentId === parent && mirrorFoldKey(sanitizeSegment(c.name)) === key);
    if (matches.length !== 1) return { id: found, unresolved: true };
    found = matches[0]!.id;
    parent = found;
  }
  return { id: found, unresolved: false };
}

const attachmentTable = (attachments: readonly IncomingAttachment[]): Array<{ sha256: string; path: string }> =>
  attachments.flatMap((a) => /^[0-9a-f]{64}$/.test(a.sha256) ? mirrorAttachmentCandidatePaths(a.sha256, a.name).map((path) => ({ sha256: a.sha256, path })) : []);

/** The metadata the operations of an edited front matter come to (the replica's edit takes the final lists, not operations). */
function toPatch(ops: ReturnType<typeof frontMatterToOps>['ops'], item: IncomingItem): MetadataPatch | null {
  if (ops.length === 0) return null;
  const patch: MetadataPatch = {};
  let tags: string[] | null = null;
  let members: string[] | null = null;
  for (const op of ops) {
    if (op.type === 'item.update') patch.title = op.patch.title;
    else if (op.type === 'tag.add') { tags ??= [...item.tags]; if (!tags.includes(op.name)) tags.push(op.name); }
    else if (op.type === 'tag.remove') { tags ??= [...item.tags]; tags = tags.filter((t) => t !== op.name); }
    else if (op.type === 'member.add') { members ??= [...item.collectionIds]; if (!members.includes(op.collectionId)) members.push(op.collectionId); }
    else if (op.type === 'member.remove') { members ??= [...item.collectionIds]; members = members.filter((m) => m !== op.collectionId); }
  }
  if (tags !== null) patch.tags = tags;
  if (members !== null) patch.collectionIds = members;
  return patch;
}

const notebookRefs = (collections: readonly IncomingCollection[]): MirrorNotebookRef[] =>
  collections.filter((c) => !c.trashed).map((c) => ({ id: c.id, name: c.name, kind: c.kind === 'notebook' ? ('notebook' as const) : ('collection' as const) }));

/** Reads the front matter of a file: its raw block, the parsed fields, and whether it was refused. */
function readFile(text: string) {
  const parts = splitMirrorFile(text);
  if (parts.frontMatterRaw === null) return { body: parts.body, raw: null as string | null, parsed: null, refused: false };
  const parsed = parseMirrorFrontMatter(parts.frontMatterRaw);
  return parsed.ok ? { body: parts.body, raw: parts.frontMatterRaw, parsed, refused: false } : { body: parts.body, raw: null as string | null, parsed: null, refused: true };
}

export function planIncoming(event: IncomingEventInput, ctx: IncomingContext): IncomingPlan {
  if (event.kind === 'gone') {
    if (ctx.item === null) return { kind: 'ignore', reason: 'no-item' };
    if (!MIRRORED_TYPES.has(ctx.item.type)) return { kind: 'refuse', reason: 'not-note' };
    return { kind: 'trash', itemId: ctx.item.id, alreadyTrashed: ctx.item.trashed };
  }
  if (event.fileText === null) return { kind: 'ignore', reason: 'no-text' };
  const file = readFile(event.fileText);
  const notes: IncomingNote[] = [];
  if (file.refused) notes.push('front-matter-refused');
  const warning = file.refused ? ('front-matter-refused' as const) : null;

  if (event.kind === 'new') {
    const fields = file.parsed?.fields;
    // a file that carries a savesphere_id is a file of our own mirror (or a copy of one): its ` ^id` suffixes are block ids; any other Markdown keeps them as text
    const trust = fields?.savesphereId !== undefined;
    const folder = notebookForFolders(event.path, ctx.collections);
    if (folder.unresolved) notes.push('folder-unresolved');
    const collectionIds = new Set<string>(folder.id === null ? [] : [folder.id]);
    for (const name of fields?.notebooks ?? []) {
      const hits = ctx.collections.filter((c) => c.kind === 'notebook' && !c.trashed && c.name.normalize('NFC').trim().toLowerCase() === name.toLowerCase());
      if (hits.length === 1) collectionIds.add(hits[0]!.id); else notes.push(hits.length === 0 ? 'notebook-unresolved' : 'notebook-ambiguous');
    }
    const title = (fields?.title !== undefined && fields.title.trim().length > 0 ? fields.title.trim() : firstHeading(file.body) ?? titleFromFileName(event.path)).slice(0, INCOMING_TITLE_MAX);
    return { kind: 'create', title, tags: fields?.tags ?? [], collectionIds: [...collectionIds], body: file.body, trustBlockIds: trust, base: file.body, frontMatterRaw: null, warning, notes };
  }

  // changed or renamed
  const item = ctx.item;
  if (item === null) return { kind: 'ignore', reason: 'no-item' };
  if (!MIRRORED_TYPES.has(item.type)) return { kind: 'refuse', reason: 'not-note' };
  const restore = item.trashed && (event.journalState === 'gone' || event.journalState === 'recycled');
  if (item.trashed && !restore) return { kind: 'ignore', reason: 'item-trashed' };
  const fileBody = mirrorPathsToInkLinks(mirrorPathsToBlobLinks(file.body, attachmentTable(ctx.attachments)), event.path.slice(event.path.lastIndexOf('/') + 1));
  const doc = ctx.docBody ?? '';
  const base = event.baseBody;
  const trust = file.parsed?.fields.savesphereId === item.id;

  let decision: 'unchanged' | 'doc-only' | 'file-only' | 'merged';
  let newBody: string | null = null;
  if (base === null) {
    notes.push('no-merge-base');
    // without a base the only safe thing is: the file already equals the document
    if (normalizeMirrorText(fileBody) !== normalizeMirrorText(doc)) return { kind: 'conflict', itemId: item.id, blocks: [] };
    decision = 'unchanged';
  } else {
    const d = decideMirrorMerge({ lastWritten: base, doc, file: fileBody }, ctx.mergeText);
    if (d.kind === 'conflict') return { kind: 'conflict', itemId: item.id, blocks: d.blocks };
    decision = d.kind;
    if (d.kind === 'file-only' || d.kind === 'merged') newBody = d.text;
  }

  let patch: MetadataPatch | null = null;
  if (file.parsed !== null) {
    const change = frontMatterToOps(file.parsed.fields, { itemId: item.id, revision: item.revision ?? 1, title: item.title, tags: item.tags, collectionIds: item.collectionIds }, notebookRefs(ctx.collections));
    if (change.idMismatch) notes.push('id-mismatch');
    else {
      patch = toPatch(change.ops, item);
      if (change.unresolvedNotebooks.length > 0) notes.push('notebook-unresolved');
      if (change.ambiguousNotebooks.length > 0) notes.push('notebook-ambiguous');
      if (change.ignoredReadOnly.length > 0) notes.push('read-only-edited');
    }
  }
  const raw = file.parsed !== null && !notes.includes('id-mismatch') ? file.raw : null;
  return { kind: 'apply', itemId: item.id, restore, decision, newBody, trustBlockIds: trust, patch, base: fileBody, frontMatterRaw: raw, warning, notes };
}
