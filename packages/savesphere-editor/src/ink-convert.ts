import * as Y from 'yjs';
import { BLOCK_ID_ATTR, atomBlocks, blockIdOf, collectBlocks, contentFragment, inkMapName, randomBlockId, readRecord, type YContainer } from '@dude-devtools/savesphere-doc';
import { InkStore } from '@dude-devtools/savesphere-ink';

/**
 * "Convert to text" for a lasso selection (32-SS4, Milestone 974, PD-223, PD-224). Pure Yjs logic, no editor and no DOM, so it is unit-tested against a bare document and shared by every host.
 *
 * Which text: the recognition record of the container (`inktext:<blockId>`, lines with stroke-ID spans) says which recognized line each stroke belongs to. **Every line that contains at least one
 * selected stroke is used, whole, in line order**, joined with single spaces into ONE paragraph (a line is the smallest unit a recognizer gives text for, so a half-selected line cannot be cut
 * in two). Partial-erase pieces and shape-snapped strokes are ordinary strokes with their own IDs, so they follow the same rule.
 *
 * Availability: convert is offered only when EVERY selected stroke is covered by at least one recognized line. A record that is stale (the strokes moved, were recoloured or cut since) is still
 * good for strokes it covers: a move changes the hash but not what the strokes say. A stroke drawn or cut after the last recognition is not covered, and then the action explains why instead.
 *
 * The write: one `Y.Doc` transaction with the ink authoring origin inserts the paragraph (with its block ID up front, so Yjs keeps the whole step in the undo stack) right AFTER the container
 * node (an `inkBlock`, or the `image` whose overlay holds the strokes) and deletes the selected strokes. The caller's `Y.UndoManager` (the controller's, scoped to the strokes map and, through
 * `addToScope`, the content fragment) then undoes both in one step. The recognition record is not touched: its stroke hash no longer matches, the scheduler re-recognizes what is left, and an
 * undo restores the strokes the old record still describes.
 */

/** The state of this device's handwriting engine as the host knows it: `none` is "this host has no engine at all" (Hub web in a browser: the Hub fills the record). */
export type ConvertToTextEngine = 'ready' | 'needs-consent' | 'downloading' | 'unavailable' | 'none';

export type ConvertToTextReason = 'no-block' | 'no-selection' | 'not-recognized' | 'empty-text';

export interface ConvertToTextPlan {
  readonly available: boolean;
  readonly reason: ConvertToTextReason | null;
  /** The sentence that explains `reason` (tooltip and accessible description), or a short summary when available. */
  readonly message: string;
  /** The text the paragraph would hold (empty when unavailable for a reason other than empty text). */
  readonly text: string;
  /** Indexes into the record's lines that contribute. */
  readonly lineIndexes: readonly number[];
  /** The selected strokes that exist in the container. */
  readonly strokeIds: readonly string[];
  /** True when recognition could still produce the text: a recognizer is ready on this device and the selection is not covered yet. The host may ask it to run and retry. */
  readonly waitable: boolean;
}

export const CONVERT_TO_TEXT_MESSAGES: Readonly<Record<'no-block' | 'no-selection' | 'empty-text' | 'ready-pending' | 'needs-consent' | 'downloading' | 'no-engine' | 'available', string>> = {
  'no-block': 'Draw or select in an ink block first.',
  'no-selection': 'Select strokes with the lasso first.',
  'empty-text': 'The recognized text for this selection is empty.',
  'ready-pending': 'Recognition has not run yet for this selection. Choosing this recognizes it now and converts it when ready.',
  'needs-consent': 'This device needs your consent before it can recognize handwriting.',
  downloading: 'The handwriting recognition model is still downloading.',
  'no-engine': 'No recognizer available on this device. Your Hub will recognize it.',
  available: 'Replace the selected strokes with their recognized text in a paragraph below.',
};

const empty = (reason: ConvertToTextReason, message: string, strokeIds: readonly string[] = [], waitable = false): ConvertToTextPlan => ({ available: false, reason, message, text: '', lineIndexes: [], strokeIds, waitable });

/** Whitespace-collapsed, trimmed text of one recognized line. */
const clean = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** What converting these strokes of this container would do, and whether it can be done now. Never writes. */
export function planConvertToText(doc: Y.Doc | null, blockId: string | null, selectedIds: readonly string[], engine: ConvertToTextEngine = 'ready'): ConvertToTextPlan {
  if (doc === null || blockId === null || !atomBlocks(doc).some((block) => block.blockId === blockId)) return empty('no-block', CONVERT_TO_TEXT_MESSAGES['no-block']);
  const strokes = doc.getMap<Y.Map<unknown>>(inkMapName(blockId));
  const ids = [...new Set(selectedIds)].filter((id) => strokes.has(id));
  if (ids.length === 0) return empty('no-selection', CONVERT_TO_TEXT_MESSAGES['no-selection']);

  const record = readRecord(doc, blockId);
  const covered = new Set<string>();
  const lineIndexes: number[] = [];
  const selected = new Set(ids);
  record?.lines.forEach((line, index) => {
    const spans = line.strokeIds ?? [];
    if (!spans.some((id) => selected.has(id))) return;
    lineIndexes.push(index);
    for (const id of spans) covered.add(id);
  });
  if (record === undefined || ids.some((id) => !covered.has(id))) {
    switch (engine) {
      case 'ready':
        return empty('not-recognized', CONVERT_TO_TEXT_MESSAGES['ready-pending'], ids, true);
      case 'needs-consent':
        return empty('not-recognized', CONVERT_TO_TEXT_MESSAGES['needs-consent'], ids);
      case 'downloading':
        return empty('not-recognized', CONVERT_TO_TEXT_MESSAGES.downloading, ids);
      default:
        return empty('not-recognized', CONVERT_TO_TEXT_MESSAGES['no-engine'], ids);
    }
  }
  const text = lineIndexes
    .map((index) => clean(record.lines[index]!.text))
    .filter((line) => line.length > 0)
    .join(' ');
  if (text.length === 0) return { ...empty('empty-text', CONVERT_TO_TEXT_MESSAGES['empty-text'], ids), lineIndexes };
  return { available: true, reason: null, message: CONVERT_TO_TEXT_MESSAGES.available, text, lineIndexes, strokeIds: ids, waitable: false };
}

export type ConvertToTextResult =
  | { ok: true; blockId: string; paragraphId: string; text: string; deleted: number }
  | { ok: false; reason: ConvertToTextReason | 'detached'; message: string };

export interface ConvertToTextOptions {
  /** The transaction origin: the one the caller's `Y.UndoManager` tracks (`INK_LOCAL_ORIGIN` for the authoring controller). Required so the step is undoable by design. */
  origin: unknown;
  engine?: ConvertToTextEngine;
  /** The caller's undo manager: the content fragment is added to its scope before the write, so one undo removes the paragraph and restores the strokes. */
  undoManager?: Y.UndoManager | null;
  makeId?: () => string;
}

/**
 * Insert the paragraph after the container and delete the selected strokes in one transaction. Returns the plan's refusal untouched (nothing written) when it is not available. The text
 * is inserted as plain text: it is recognized handwriting, never markup.
 */
export function convertInkSelectionToText(doc: Y.Doc, blockId: string | null, selectedIds: readonly string[], options: ConvertToTextOptions): ConvertToTextResult {
  const plan = planConvertToText(doc, blockId, selectedIds, options.engine ?? 'ready');
  if (!plan.available || blockId === null) return { ok: false, reason: plan.reason ?? 'no-block', message: plan.message };
  const container = atomBlocks(doc).find((block) => block.blockId === blockId)?.element;
  const parent = container?.parent as YContainer | null | undefined;
  if (!container || !parent) return { ok: false, reason: 'detached', message: CONVERT_TO_TEXT_MESSAGES['no-block'] };
  const index = parent.toArray().indexOf(container);
  if (index < 0) return { ok: false, reason: 'detached', message: CONVERT_TO_TEXT_MESSAGES['no-block'] };

  const used = new Set(collectBlocks(contentFragment(doc)).map((block) => blockIdOf(block.element)));
  const makeId = options.makeId ?? randomBlockId;
  let paragraphId = makeId();
  while (used.has(paragraphId)) paragraphId = makeId();

  options.undoManager?.addToScope(contentFragment(doc));
  const store = new InkStore(doc, { container: inkMapName(blockId), origin: options.origin });
  doc.transact(() => {
    // The block ID is set before the node is integrated: a follow-up transaction that adds it would sit outside the undo stack and take the whole step with it.
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.setAttribute(BLOCK_ID_ATTR, paragraphId);
    parent.insert(index + 1, [paragraph]);
    const text = new Y.XmlText();
    paragraph.insert(0, [text]);
    text.insert(0, plan.text);
    store.erase([...plan.strokeIds]);
  }, options.origin);
  return { ok: true, blockId, paragraphId, text: plan.text, deleted: plan.strokeIds.length };
}
