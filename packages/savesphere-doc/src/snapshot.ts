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

/** The size one restore transaction aims at (PD-161: a bulk insert is split by its writer into transactions of at most 64 KiB). */
export const RESTORE_TRANSACTION_BYTES = 64 * 1024;

export interface BatchedRestoreResult {
  changed: boolean;
  /** The forward updates in order (empty when nothing changed): one deleting the differing middle, then the inserts, each aimed at `maxBytes`. */
  updates: Uint8Array[];
  kept: { leading: number; trailing: number };
  removed: number;
  inserted: number;
}

const encoder = new TextEncoder();

/**
 * `restoreAsForwardEdit` for a restore that must fit the update frames of PD-161: the same diff (an unchanged head and tail stay), but the
 * differing middle goes in as several transactions, so each produced update is at most about `maxBytes`. A block's cost is estimated from its
 * serialized form with a 30% margin (measured: the real update runs about 10% over the bare serialized text), so groups stay under the limit; a single block larger than `maxBytes` is one update
 * of its own. `liveDoc` is changed by the updates in order; apply the same updates to the real document to reproduce the result.
 */
export function restoreAsBatchedForwardEdit(liveDoc: Y.Doc, snapshotUpdate: Uint8Array, maxBytes = RESTORE_TRANSACTION_BYTES, origin: unknown = RESTORE_ORIGIN): BatchedRestoreResult {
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
    const kept = { leading: lead, trailing: trail };
    if (removeCount === 0 && insertNodes.length === 0) return { changed: false, updates: [], kept, removed: 0, inserted: 0 };

    const updates: Uint8Array[] = [];
    const capture = (update: Uint8Array): void => { updates.push(update); };
    liveDoc.on('update', capture);
    try {
      if (removeCount > 0) liveDoc.transact(() => { live.delete(lead, removeCount); }, origin);
      let position = lead;
      let group: YNodeChild[] = [];
      let groupBytes = 0;
      const flush = (): void => {
        if (group.length === 0) return;
        const nodes = group;
        const at = position;
        liveDoc.transact(() => { live.insert(at, nodes.map(node => (isElement(node) ? node.clone() : (node as Y.XmlText).clone()))); }, origin);
        position += nodes.length;
        group = [];
        groupBytes = 0;
      };
      for (const node of insertNodes) {
        const cost = Math.ceil(encoder.encode(node.toString()).byteLength * 1.3) + 64;
        if (group.length > 0 && groupBytes + cost > maxBytes) flush();
        group.push(node);
        groupBytes += cost;
      }
      flush();
    } finally {
      liveDoc.off('update', capture);
    }
    return { changed: true, updates, kept, removed: removeCount, inserted: insertNodes.length };
  } finally {
    fork.destroy();
  }
}
