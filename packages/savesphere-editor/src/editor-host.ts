import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import {
  DOC_STATE_CEILING_BYTES,
  DOC_UPDATE_CEILING_BYTES,
  checkStateCeiling,
  checkUpdateCeiling,
  IMAGE_NODE_NAME,
  INK_BLOCK_NODE_NAME,
  INK_MAP_PREFIX,
  BLOCK_ID_ATTR,
  createNoteDoc,
  extractFromDoc,
  inkMapName,
  repairDuplicateBlockIds,
} from '@dude-devtools/savesphere-doc';
import { InkLimitError, InkStore, measureInkMap, unpackStrokeData } from '@dude-devtools/savesphere-ink';
import {
  BRIDGE_PROTOCOL_VERSION,
  bytesOf,
  encodeToNative,
  parseToEditor,
  snapshotMessage,
  updateMessage,
  type BridgeErrorCode,
  type BridgeInkCancelReason,
  type BridgeSaveState,
  type ToEditorMessage,
  type ToNativeMessage,
} from './bridge.js';
import { editorCompatibility } from './compatibility.js';
import { createSaveSphereExtensions } from './extensions.js';

const NATIVE_ORIGIN = 'native';

export interface EditorHostOptions {
  element: HTMLElement;
  /** Deliver one frame to native (`ReactNativeWebView.postMessage` in the WebView). */
  post: (frame: string) => void;
  /** Delay before local edits are flushed as one merged update. */
  flushDelayMs?: number;
  /** Delay before the derived passages and links are reported after remote content was applied. */
  derivedDelayMs?: number;
  onSaveState?: (state: BridgeSaveState) => void;
  /** How an `image` node gets its bytes (PD-223): the host turns a SHA-256 into a `blob:` or `data:image/` URL. */
  resolveImageSrc?: (sha256: string) => string | Promise<string> | undefined;
}

/** The last tool state native sent (PD-222), for the ink authoring code that arrives with the pointer handling. */
export type InkToolState = Extract<ToEditorMessage, { type: 'ink-tool' }>;

export interface EditorHost {
  /** Feed one frame received from native. Never throws. */
  receive(frame: unknown): void;
  /** The current editor, once `init` has been applied. */
  editor(): Editor | null;
  /** The last `ink-tool` message native sent, or null. */
  inkTool(): InkToolState | null;
  /** Flush pending local edits now. */
  flush(): void;
  destroy(): void;
}

/**
 * The editor side of the Android bridge (PD-173): speaks the versioned frames of `bridge.ts`, edits a Y.Doc through the
 * SaveSphere extensions, and posts every local change as a base64 update with the derived passages and links. It never
 * touches storage or the network; native owns durability and acknowledges each update.
 */
export function createEditorHost(options: EditorHostOptions): EditorHost {
  const flushDelay = options.flushDelayMs ?? 120;
  const derivedDelay = options.derivedDelayMs ?? 200;
  let doc: Y.Doc | null = null;
  let editor: Editor | null = null;
  let seq = 0;
  let pending: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let derivedTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when the merged state went over the ceiling: the note stays read-only until it is reopened. */
  let locked = false;
  /** Set when the document was written by a newer editor schema (PD-223): the note stays read-only and untouched, and native shows "Update DUDE". */
  let incompatible = false;
  let inkTool: InkToolState | null = null;

  const send = (message: ToNativeMessage): void => {
    const encoded = encodeToNative(message);
    if (encoded.ok) options.post(encoded.frame);
    else if (message.type !== 'error') fail('malformed-frame', `could not encode ${message.type}: ${encoded.detail}`);
  };
  const fail = (code: BridgeErrorCode, message: string): void => {
    const encoded = encodeToNative({ type: 'error', code, message: message.slice(0, 512) });
    if (encoded.ok) options.post(encoded.frame);
  };

  const emit = (update: Uint8Array): void => {
    const verdict = checkUpdateCeiling(update, DOC_UPDATE_CEILING_BYTES);
    if (!verdict.ok) return fail('update-too-large', `an update of ${update.byteLength} bytes is over the ${DOC_UPDATE_CEILING_BYTES}-byte ceiling`);
    if (!doc) return;
    send(updateMessage(++seq, update, extractFromDoc(doc)));
  };

  const flush = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = pending;
    pending = [];
    if (!batch.length) return;
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    // A merged batch over the frame ceiling falls back to the transactions it was made of.
    if (merged.byteLength <= DOC_UPDATE_CEILING_BYTES) emit(merged);
    else for (const update of batch) emit(update);
  };

  /**
   * Remote content changed the text without an edit here, so no `update` frame carries the passages and links: report them once things settle, so native can
   * clear its stale-derived mark (a local edit's own `update` frame already carries them).
   */
  const scheduleDerived = (): void => {
    if (derivedTimer) clearTimeout(derivedTimer);
    derivedTimer = setTimeout(() => {
      derivedTimer = null;
      if (doc) send({ type: 'derived', ...extractFromDoc(doc) });
    }, derivedDelay);
  };

  /** A wikilink to another item opens it in native; every other link (external, unresolved) does nothing here: the WebView never navigates. */
  const onClick = (event: Event): void => {
    const anchor = (event.target as Element | null)?.closest?.('a');
    if (!anchor) return;
    event.preventDefault();
    const targetItemId = anchor.getAttribute('data-target-item-id');
    if (anchor.hasAttribute('data-wikilink') && targetItemId) {
      const targetBlockId = anchor.getAttribute('data-target-block-id');
      send({ type: 'open-link', targetItemId, ...(targetBlockId ? { targetBlockId } : {}) });
    }
  };
  options.element.addEventListener('click', onClick);

  const teardown = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (derivedTimer) clearTimeout(derivedTimer);
    derivedTimer = null;
    pending = [];
    editor?.destroy();
    doc?.destroy();
    editor = null;
    doc = null;
    seq = 0;
    locked = false;
    incompatible = false;
    inkTool = null;
  };

  /** Reads the document's recorded schema version; when it is newer than this editor reads, goes read-only and tells native once. */
  const checkCompatibility = (): boolean => {
    if (!doc) return true;
    const compat = editorCompatibility(doc);
    if (compat.writable || incompatible) return compat.writable;
    incompatible = true;
    editor?.setEditable(false);
    send({ type: 'update-required', documentVersion: compat.documentVersion ?? 0, supportedVersion: compat.supportedVersion });
    return false;
  };

  const open = (itemId: string, readOnly: boolean, stateBase64: string): void => {
    teardown();
    const next = createNoteDoc();
    try {
      if (stateBase64) Y.applyUpdate(next, bytesOf(stateBase64), NATIVE_ORIGIN);
    } catch (error) {
      next.destroy();
      return fail('init-failed', error instanceof Error ? error.message : 'the state could not be applied');
    }
    const size = checkStateCeiling(Y.encodeStateAsUpdate(next).byteLength, DOC_STATE_CEILING_BYTES);
    if (!size.ok) {
      next.destroy();
      return fail('doc-too-large', `a state of ${size.bytes} bytes is over the ${size.limit}-byte ceiling`);
    }
    const compat = editorCompatibility(next);
    // Duplicate block IDs that survived concurrent edits are repaired deterministically on open (never regenerated at random). A document of a newer schema is never written to.
    if (compat.writable) repairDuplicateBlockIds(next, NATIVE_ORIGIN);
    doc = next;
    next.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === NATIVE_ORIGIN) return;
      pending.push(update);
      if (!timer) timer = setTimeout(flush, flushDelay);
    });
    // A document of a newer schema may hold nodes this editor does not know, and a bound editor would delete what it cannot build: it gets an unbound, empty, read-only
    // editor instead and the document stays exactly as it was. Native shows its own read-only text and the "Update DUDE" notice.
    editor = new Editor({
      element: options.element,
      extensions: createSaveSphereExtensions(compat.writable ? { document: next, resolveImageSrc: options.resolveImageSrc } : {}),
      editable: !readOnly && compat.writable,
    });
    options.element.dataset.itemId = itemId;
    if (!compat.writable) checkCompatibility();
    if (stateBase64) scheduleDerived();
  };

  /** Applies bytes native sent (no echo). Returns false, after reporting it, when one could not be applied. */
  const applyRemote = (updates: readonly string[]): boolean => {
    if (!doc) {
      fail('apply-failed', 'a remote update arrived before init');
      return false;
    }
    for (const text of updates) {
      try {
        Y.applyUpdate(doc, bytesOf(text), NATIVE_ORIGIN);
      } catch (error) {
        fail('apply-failed', error instanceof Error ? error.message : 'the update could not be applied');
        return false;
      }
    }
    scheduleDerived();
    checkCompatibility();
    return true;
  };

  const cancelInk = (blockId: string, strokeId: string, reason: BridgeInkCancelReason): void => send({ type: 'ink-cancel', blockId, strokeId, reason });

  /** Whether the document has an `inkBlock` (or an `image`, whose overlay is an ink container) with this block ID. */
  const hasInkContainer = (blockId: string): boolean => {
    let found = false;
    editor?.state.doc.descendants(node => {
      if (found) return false;
      if ((node.type.name === INK_BLOCK_NODE_NAME || node.type.name === IMAGE_NODE_NAME) && node.attrs[BLOCK_ID_ATTR] === blockId) found = true;
      return !found;
    });
    return found;
  };

  /** Encoded ink bytes of the note's other containers, so the per-note limit is checked across all of them. */
  const otherInkBytes = (blockId: string): number => {
    if (!doc) return 0;
    let bytes = 0;
    for (const name of doc.share.keys()) {
      if (!name.startsWith(INK_MAP_PREFIX) || name === inkMapName(blockId)) continue;
      bytes += measureInkMap(doc.getMap<Y.Map<unknown>>(name)).bytes;
    }
    return bytes;
  };

  /**
   * A finished stroke from the native wet layer (PD-222): commit it to `ink:<blockId>`, and acknowledge after two animation frames (the first is before the frame that holds
   * the pixels), so native removes its wet copy only once the dry stroke is on screen. A stroke the document cannot take is cancelled with the reason.
   */
  const commitInkStroke = (message: Extract<ToEditorMessage, { type: 'ink-stroke' }>): void => {
    const { blockId, strokeId } = message;
    if (!doc || !editor || incompatible || locked || !editor.isEditable) return cancelInk(blockId, strokeId, 'read-only');
    if (!hasInkContainer(blockId)) return cancelInk(blockId, strokeId, 'missing-block');
    try {
      const data = unpackStrokeData(bytesOf(message.dataBase64));
      new InkStore(doc, { container: inkMapName(blockId), otherInkBytes: () => otherInkBytes(blockId) }).add({ id: strokeId, ...data, color: message.color ?? 'auto' });
    } catch (error) {
      return cancelInk(blockId, strokeId, error instanceof InkLimitError ? 'limit' : 'invalid');
    }
    const frame = (callback: () => void): void => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => callback());
      else setTimeout(callback, 16);
    };
    frame(() => frame(() => send({ type: 'ink-ack', blockId, strokeId })));
  };

  return {
    receive(frame) {
      const parsed = parseToEditor(frame);
      if (!parsed.ok) return fail(parsed.reason === 'unsupported-version' ? 'unsupported-version' : 'malformed-frame', parsed.detail);
      const message = parsed.message;
      switch (message.type) {
        case 'init':
          return open(message.itemId, message.readOnly, message.stateBase64);
        case 'remote-update':
          applyRemote([message.updateBase64]);
          return;
        case 'remote-updates':
        case 'remote-state': {
          if (!applyRemote(message.type === 'remote-updates' ? message.updates : [message.stateBase64])) return;
          // A batch or a rebase can push the merged state over the ceiling: refuse further edits and say why.
          const size = checkStateCeiling(Y.encodeStateAsUpdate(doc!).byteLength, DOC_STATE_CEILING_BYTES);
          if (!size.ok) {
            locked = true;
            editor?.setEditable(false);
            fail('doc-too-large', `a state of ${size.bytes} bytes is over the ${size.limit}-byte ceiling`);
          }
          return;
        }
        case 'set-read-only':
          editor?.setEditable(!message.readOnly && !locked && !incompatible);
          return;
        case 'ink-tool':
          inkTool = message;
          return;
        case 'ink-stroke':
          return commitInkStroke(message);
        case 'ink-cancel':
          // Native dropped a stroke before it committed: the editor stages nothing for a stroke until it arrives whole, so there is nothing to undo.
          return;
        case 'request-snapshot':
          if (!doc) return;
          flush();
          return send(snapshotMessage(Y.encodeStateAsUpdate(doc), extractFromDoc(doc)));
        case 'save-state':
          options.onSaveState?.(message.state);
          return;
        case 'ack':
        case 'attachment-result':
          return;
      }
    },
    editor: () => editor,
    inkTool: () => inkTool,
    flush,
    destroy() {
      options.element.removeEventListener('click', onClick);
      teardown();
    },
  };
}

/** The first frame a freshly loaded editor posts, so native knows it may send `init`. */
export function readyFrame(): string {
  const encoded = encodeToNative({ type: 'ready', protocol: BRIDGE_PROTOCOL_VERSION });
  if (!encoded.ok) throw new Error(encoded.detail);
  return encoded.frame;
}
