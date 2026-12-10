import * as Y from 'yjs';
import { TITLE_MAX_LENGTH } from '@dude-devtools/savesphere';
import { DOC_STATE_CEILING_BYTES, blockIdOf, captureUpdates, collectBlocks, contentFragment, createNoteDoc, randomBlockId } from '@dude-devtools/savesphere-doc';
import {
  NOTE_STATE_MAX_BYTES, TRANSACTION_BUDGET, buildDocFromBlocks, ensureIds, insertBlocksChunked, markdownToIR, plainTextToIR,
} from '@dude-devtools/savesphere-doc/markdown-to-doc';
import type { Block } from '@dude-devtools/savesphere-doc/markdown-to-doc';
import { SaveSphereError } from '../context.js';

/**
 * The document of a capture, built on the Hub (32-SS3, Milestone 894, PD-184, PD-204). Captured text is untrusted: it is read as Markdown with every line break kept, with no front matter
 * split and no `^blockId` suffix honoured, and it can never become anything the editor schema does not have. The owner's own remark goes first, as a quote.
 *
 * PD-204: a capture is at most 256 KiB, so the 2 MiB source rule never applies here, but a hostile 256 KiB (every word its own formatted run, about 50 bytes of state each) can still
 * encode past the 3.5 MiB state limit. Then the text is built as plain paragraphs with no formatting at all (about one byte of state per byte), which always fits; a capture is never turned
 * into a file item, because there is no blob to hold the text and the owner's note must exist.
 */
export const CAPTURE_APPEND_ORIGIN = 'capture-append';

export interface CaptureBodyParts {
  text?: string;
  remark?: string;
}

export interface BuiltCaptureBody {
  updates: Uint8Array[];
  stateBytes: number;
  /** `plain` when the Markdown build was over the state limit and the text was built without formatting. */
  mode: 'markdown' | 'plain';
}

function blocksFor(parts: CaptureBodyParts, mode: 'markdown' | 'plain'): Block[] {
  const blocks: Block[] = [];
  if (parts.remark !== undefined) {
    const quoted = plainTextToIR(parts.remark);
    if (quoted.length > 0) blocks.push({ type: 'blockquote', attrs: {}, children: quoted });
  }
  if (parts.text !== undefined) {
    blocks.push(...(mode === 'markdown'
      ? markdownToIR(parts.text, { softBreaks: 'break', frontMatter: 'keep', blockIdSuffix: false }).blocks
      : plainTextToIR(parts.text)));
  }
  return blocks;
}

/** The body of a new capture, or `null` when there is nothing to write (no text and no remark). */
export function buildCaptureBody(parts: CaptureBodyParts, makeId: () => string = randomBlockId, stateMaxBytes: number = NOTE_STATE_MAX_BYTES): BuiltCaptureBody | null {
  for (const mode of ['markdown', 'plain'] as const) {
    const blocks = blocksFor(parts, mode);
    if (blocks.length === 0) return null;
    const built = buildDocFromBlocks(blocks, { makeId });
    built.doc.destroy();
    if (built.stateBytes <= stateMaxBytes) return { updates: built.updates, stateBytes: built.stateBytes, mode };
  }
  throw new SaveSphereError('limit-exceeded', 'The text is too large to save as a note.');
}

/** The "Captured again" block of PD-185: a dated heading, the owner's remark as a quote and the text. */
export function capturedAgainBlocks(parts: CaptureBodyParts, date: string, channel: string, mode: 'markdown' | 'plain'): Block[] {
  const body = blocksFor(parts, mode);
  if (body.length === 0) return [];
  return [{ type: 'heading', attrs: { level: 3 }, inline: [{ t: 'text', s: `Captured again ${date} (${channel})`, m: {} }] }, ...body];
}

/**
 * The updates that append `blocks` to the end of an existing document whose merged state is `state`, or `null` when the result would pass the state ceiling (PD-161, 4 MiB unless the store says otherwise; then the repeated
 * capture is still recorded, but its text is not added). Each update is a transaction of at most `TRANSACTION_BUDGET` bytes.
 */
export function planAppend(state: Uint8Array, blocks: Block[], makeId: () => string = randomBlockId, stateCeiling: number = DOC_STATE_CEILING_BYTES): Uint8Array[] | null {
  if (blocks.length === 0) return [];
  const scratch = createNoteDoc();
  try {
    Y.applyUpdate(scratch, state);
    const fragment = contentFragment(scratch);
    const used = new Set(collectBlocks(fragment).map((block) => blockIdOf(block.element)).filter((id): id is string => id !== undefined));
    ensureIds(blocks, used, makeId);
    const updates = captureUpdates(scratch, () => { insertBlocksChunked(scratch, fragment, fragment.length, blocks, TRANSACTION_BUDGET, CAPTURE_APPEND_ORIGIN); });
    return Y.encodeStateAsUpdate(scratch).byteLength > stateCeiling ? null : updates;
  } finally {
    scratch.destroy();
  }
}

const CONTROL = new RegExp(`[\x00-\x1f\x7f${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]+`, 'g');

function clip(text: string, max: number): string {
  const chars = Array.from(text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** A title the capture's own words give it: the first non-empty line, without a leading Markdown marker, at most 80 characters. Empty when there are none. */
export function titleFromText(text: string | undefined): string {
  if (text === undefined) return '';
  for (const line of text.split(/\r\n|\r|\n/)) {
    const cleaned = line
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)*/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(\*\*|__|~~|\*|`)(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .trim();
    if (cleaned.trim().length > 0) return clip(cleaned, 80);
  }
  return '';
}

/** A caller's own title, cleaned and limited to the title ceiling; empty when there is none. */
export function cleanTitle(title: string | undefined): string {
  return title === undefined ? '' : clip(title, TITLE_MAX_LENGTH);
}

export { clip as clipText };
