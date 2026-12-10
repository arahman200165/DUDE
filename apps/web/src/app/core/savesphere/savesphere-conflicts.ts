import type { SaveSphereItem } from '@dude-devtools/contracts/hub';
import type { SaveSphereFailedOp } from './savesphere.port';
import { SAVESPHERE_REASON_MESSAGES } from './savesphere-errors';

/**
 * Plain-language reasons for the Needs review list and for changes the Hub refused (Milestone 878, chunk B2; PD-159, PD-160). The sentences are fixed: nothing the Hub
 * or the owner typed is repeated, and a link only ever names an item id. The text says what happened to the owner's edit, never just that a flag is set.
 */

export const CONFLICT_COPY_REASON = 'Edited on two devices — this is the copy of the other version.';
export const DELETED_EDIT_REASON = 'Edited while deleted elsewhere — kept in trash with your edit.';
export const GENERIC_REVIEW_REASON = 'This item needs a look.';

export type ReviewReasonKind = 'conflict-copy' | 'deleted-edit' | 'other';

export interface ReviewReason {
  readonly kind: ReviewReasonKind;
  /** One sentence for the row and the detail banner. */
  readonly text: string;
  /** The other version (`conflictOf`) to open, for a conflict copy. */
  readonly link: { readonly itemId: string; readonly label: string } | null;
  /** What resolving does, so "Mark reviewed" is never a mystery. */
  readonly hint: string;
}

export function reviewReason(item: Pick<SaveSphereItem, 'conflictOf' | 'deletedEdit'>): ReviewReason {
  if (item.conflictOf !== null) {
    return {
      kind: 'conflict-copy',
      text: CONFLICT_COPY_REASON,
      link: { itemId: item.conflictOf, label: 'Open the original' },
      hint: 'Compare the two, keep what you want (edit this copy, or trash it), then mark it reviewed. Nothing was lost.',
    };
  }
  if (item.deletedEdit) {
    return {
      kind: 'deleted-edit',
      text: DELETED_EDIT_REASON,
      link: null,
      hint: 'Restore it from the trash to keep it, or leave it there, then mark it reviewed. Your edit was not dropped.',
    };
  }
  return { kind: 'other', text: GENERIC_REVIEW_REASON, link: null, hint: 'Mark it reviewed once you have looked.' };
}

/** What a host that cannot clear the flag (the desktop copy) says in place of the "Mark reviewed" button. */
export const MARK_REVIEWED_NEEDS_HUB = 'Marking this reviewed needs the Hub. Open DUDE-DevTools from your Hub in a browser; until then it stays listed here.';

// ---- Changes the Hub refused ----------------------------------------------------------------------------------------------------------------------

const OP_LABELS: Readonly<Record<string, string>> = {
  'item.create': 'New note',
  'item.update': 'Edit',
  'item.trash': 'Move to the trash',
  'item.restore': 'Restore from the trash',
};

const REFUSAL_REASONS: Readonly<Record<string, string>> = {
  'not-found': 'The item no longer exists on the Hub.',
  'stale-revision': 'The item changed on the Hub first, so this edit was refused.',
  'too-large': 'The change was larger than the Hub accepts.',
  'limit-exceeded': 'The change went past a limit (50 tags or collections per item).',
  'vault-type': 'That kind of item is not handled here.',
};

export interface FailedOpView {
  readonly opId: string;
  readonly itemId: string | null;
  readonly label: string;
  /** Always the word `failed` (PD-164's closed vocabulary), never colour alone. */
  readonly state: 'failed';
  readonly reason: string;
  readonly advice: string;
  readonly dismissLabel: string;
}

export function failedOpView(op: SaveSphereFailedOp): FailedOpView {
  const label = OP_LABELS[op.type] ?? 'Change';
  const reason = (op.reason !== null ? REFUSAL_REASONS[op.reason] ?? SAVESPHERE_REASON_MESSAGES[op.reason] : undefined) ?? 'The Hub refused this change.';
  return {
    opId: op.opId,
    itemId: op.itemId,
    label,
    state: 'failed',
    reason,
    advice: op.type === 'item.create'
      ? 'The note was not created on the Hub. Dismissing this removes the unsent note from this device.'
      : 'This device now shows the Hub’s version of the item. Make the change again if you still want it, then dismiss this.',
    dismissLabel: 'Dismiss',
  };
}
