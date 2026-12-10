import { utf8ByteLength } from '@dude-devtools/savesphere';
import { DOC_STATE_CEILING_BYTES, randomBlockId } from '@dude-devtools/savesphere-doc';
import {
  NOTE_SOURCE_MAX_BYTES, NOTE_STATE_MAX_BYTES, buildDocFromBlocks, buildNoteFromMarkdown, plainTextToIR,
} from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { TooLargeReason } from '@dude-devtools/savesphere-doc/markdown-to-doc';

/**
 * The document of an imported item (32-SS3, Milestone 912, PD-197, PD-204). Imported text is untrusted, so Markdown is read with no front-matter split and no `^blockId` suffix honoured (the capture
 * rules), and `plain` text is read as paragraphs with no syntax at all. The PD-204 size rule applies to both: a source over 2 MiB, or a built state over 3.5 MiB, is NOT built; the caller stores the
 * text as a `file` item (its original) and reports "too large for a note". The build is in transactions of at most 48 KiB (`TRANSACTION_BUDGET`, under the 64 KiB of PD-161); the updates are applied
 * in order by the document store.
 */
export type ImportBody =
  | { kind: 'empty' }
  | { kind: 'note'; updates: Uint8Array[]; stateBytes: number }
  | { kind: 'file'; reason: TooLargeReason; sourceBytes: number };

export interface ImportBuildOptions {
  makeId?: () => string;
  stateMaxBytes?: number;
  sourceMaxBytes?: number;
}

export function buildImportBody(body: { format: 'markdown' | 'plain'; text: string } | null, options: ImportBuildOptions = {}): ImportBody {
  if (body === null || body.text.trim().length === 0) return { kind: 'empty' };
  const makeId = options.makeId ?? randomBlockId;
  const sourceMax = options.sourceMaxBytes ?? NOTE_SOURCE_MAX_BYTES;
  const stateMax = Math.min(options.stateMaxBytes ?? NOTE_STATE_MAX_BYTES, DOC_STATE_CEILING_BYTES);
  if (body.format === 'markdown') {
    const built = buildNoteFromMarkdown(body.text, { frontMatter: 'keep', blockIdSuffix: false, makeId, sourceMaxBytes: sourceMax, stateMaxBytes: stateMax });
    if (built.kind === 'file') return { kind: 'file', reason: built.reason, sourceBytes: built.sourceBytes };
    built.build.doc.destroy();
    return { kind: 'note', updates: built.build.updates, stateBytes: built.build.stateBytes };
  }
  const sourceBytes = utf8ByteLength(body.text);
  if (sourceBytes > sourceMax) return { kind: 'file', reason: 'source-too-large', sourceBytes };
  const blocks = plainTextToIR(body.text);
  if (blocks.length === 0) return { kind: 'empty' };
  const built = buildDocFromBlocks(blocks, { makeId });
  built.doc.destroy();
  if (built.stateBytes > stateMax) return { kind: 'file', reason: 'state-too-large', sourceBytes };
  return { kind: 'note', updates: built.updates, stateBytes: built.stateBytes };
}
