import * as Y from 'yjs';
import { CONTENT_FIELD, contentFragment, isElement, type YNodeChild } from './doc.js';

/** Transaction origin for a restore; a restore is a forward edit on the live document. */
export const RESTORE_ORIGIN = 'savesphere:restore';

/** Materialize a stored snapshot (a full-state update) into a throwaway document. */
export function forkSnapshot(snapshotUpdate: Uint8Array): Y.Doc {
  const fork = new Y.Doc();
  Y.applyUpdate(fork, snapshotUpdate);
  fork.getXmlFragment(CONTENT_FIELD);
  return fork;
}

export interface RestoreResult {
  /** True when the live document changed. */
  changed: boolean;
  /** The forward update the restore produced (empty when nothing changed); history only grows. */
  update: Uint8Array | null;
  kept: { leading: number; trailing: number };
  removed: number;
  inserted: number;
}

function sameKey(a: YNodeChild, b: YNodeChild): boolean {
  return a.toString() === b.toString();
}

/**
 * Restore a snapshot as a forward edit: fork the snapshot into a temporary document, then in one transaction on the live
 * document replace only the differing middle of the top-level content (an unchanged leading and trailing run is left
 * alone) with clones of the snapshot's blocks. Attributes, including block IDs, are preserved by the clone, and no
 * Yjs history is rewound, so the result merges with concurrent edits like any other edit. The caller writes the
 * `pre-restore` snapshot first.
 */
export function restoreAsForwardEdit(liveDoc: Y.Doc, snapshotUpdate: Uint8Array, origin: unknown = RESTORE_ORIGIN): RestoreResult {
  const fork = forkSnapshot(snapshotUpdate);
  try {
    const live = contentFragment(liveDoc);
    const target = contentFragment(fork).toArray();
    const current = live.toArray();
    let lead = 0;
    while (lead < current.length && lead < target.length && sameKey(current[lead], target[lead])) lead++;
    let trail = 0;
    while (trail < current.length - lead && trail < target.length - lead && sameKey(current[current.length - 1 - trail], target[target.length - 1 - trail])) trail++;
    const removeCount = current.length - lead - trail;
    const insertNodes = target.slice(lead, target.length - trail);
    if (removeCount === 0 && insertNodes.length === 0) return { changed: false, update: null, kept: { leading: lead, trailing: trail }, removed: 0, inserted: 0 };
    let emitted: Uint8Array | null = null;
    const listener = (update: Uint8Array): void => {
      emitted = update;
    };
    liveDoc.on('update', listener);
    try {
      liveDoc.transact(() => {
        if (removeCount > 0) live.delete(lead, removeCount);
        if (insertNodes.length > 0) live.insert(lead, insertNodes.map(node => (isElement(node) ? node.clone() : (node as Y.XmlText).clone())));
      }, origin);
    } finally {
      liveDoc.off('update', listener);
    }
    return { changed: true, update: emitted, kept: { leading: lead, trailing: trail }, removed: removeCount, inserted: insertNodes.length };
  } finally {
    fork.destroy();
  }
}
