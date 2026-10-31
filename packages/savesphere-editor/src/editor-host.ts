import { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import {
  DOC_STATE_CEILING_BYTES,
  DOC_UPDATE_CEILING_BYTES,
  checkStateCeiling,
  checkUpdateCeiling,
  createNoteDoc,
  extractFromDoc,
  repairDuplicateBlockIds,
} from '@dude/savesphere-doc';
import {
  BRIDGE_PROTOCOL_VERSION,
  bytesOf,
  encodeToNative,
  parseToEditor,
  snapshotMessage,
  updateMessage,
  type BridgeErrorCode,
  type BridgeSaveState,
  type ToNativeMessage,
} from './bridge.js';
import { createSaveSphereExtensions } from './extensions.js';

const NATIVE_ORIGIN = 'native';

export interface EditorHostOptions {
  element: HTMLElement;
  /** Deliver one frame to native (`ReactNativeWebView.postMessage` in the WebView). */
  post: (frame: string) => void;
  /** Delay before local edits are flushed as one merged update. */
  flushDelayMs?: number;
  onSaveState?: (state: BridgeSaveState) => void;
}

export interface EditorHost {
  /** Feed one frame received from native. Never throws. */
  receive(frame: unknown): void;
  /** The current editor, once `init` has been applied. */
  editor(): Editor | null;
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
  let doc: Y.Doc | null = null;
  let editor: Editor | null = null;
  let seq = 0;
  let pending: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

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

  const teardown = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    pending = [];
    editor?.destroy();
    doc?.destroy();
    editor = null;
    doc = null;
    seq = 0;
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
    // Duplicate block IDs that survived concurrent edits are repaired deterministically on open (never regenerated at random).
    repairDuplicateBlockIds(next, NATIVE_ORIGIN);
    doc = next;
    next.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === NATIVE_ORIGIN) return;
      pending.push(update);
      if (!timer) timer = setTimeout(flush, flushDelay);
    });
    editor = new Editor({ element: options.element, extensions: createSaveSphereExtensions({ document: next }), editable: !readOnly });
    options.element.dataset.itemId = itemId;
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
          if (!doc) return fail('apply-failed', 'a remote update arrived before init');
          try {
            Y.applyUpdate(doc, bytesOf(message.updateBase64), NATIVE_ORIGIN);
          } catch (error) {
            fail('apply-failed', error instanceof Error ? error.message : 'the update could not be applied');
          }
          return;
        case 'set-read-only':
          editor?.setEditable(!message.readOnly);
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
    flush,
    destroy: teardown,
  };
}

/** The first frame a freshly loaded editor posts, so native knows it may send `init`. */
export function readyFrame(): string {
  const encoded = encodeToNative({ type: 'ready', protocol: BRIDGE_PROTOCOL_VERSION });
  if (!encoded.ok) throw new Error(encoded.detail);
  return encoded.frame;
}
