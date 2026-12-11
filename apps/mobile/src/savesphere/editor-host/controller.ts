import {
  BRIDGE_MAX_BATCH_UPDATES, BRIDGE_PROTOCOL_VERSION, BRIDGE_STATE_CEILING_BYTES, BRIDGE_UPDATE_CEILING_BYTES, base64ToBytes, bytesToBase64, encodeToEditor, parseToNative,
  type BridgeErrorCode, type BridgeSaveState, type ToEditorMessage, type ToNativeMessage,
} from '@dude-devtools/savesphere/bridge/index';
import { noteBodyDocId } from '@dude-devtools/savesphere/doc-kinds';
import type { MobileReplica } from '../replica';
import { ReplicaError } from '../types';
import type { MaterializedDoc } from '../types';
import { editorAccess, type ReadOnlyReason } from './access';

/**
 * The native half of the Android editor bridge (Milestone 881, PD-173, PD-164, PD-161). The editor runs in the bundled WebView; Hermes never runs Yjs, so this controller is
 * the WebView's storage: it speaks the versioned frames of `@dude-devtools/savesphere/bridge`, keeps every Yjs byte opaque and talks only to the replica. It is pure (no React Native
 * import): the component supplies `post` (the WebView `postMessage`) and the callbacks, a node spec supplies fakes.
 *
 * - `ready` -> `init` with the Hub snapshot, then the numbered log and the unsent local updates, in order, as `remote-updates` batches (native cannot merge them into one state).
 * - `update` -> `appendLocalUpdate` (with the derived passages and links), then `ack` and `save-state`. An update over 256 KiB, or one the editor refuses, is NOT stored: the note
 *   goes read-only with the save state `failed` and a banner until the owner discards the change and reloads (`discard`), as on the web (31J).
 * - Sync changes the document (`onChange` doc event): updates the editor has not seen go out as `remote-updates` (or `remote-state` after a rebase beyond what it holds). Its own
 *   updates are never echoed back, including the numbered copies that return after the Hub accepted them.
 * - `derived` and `snapshot` frames feed `replaceDerived`, which clears the replica's stale-derived mark after remote content arrived.
 * - `update-required` (protocol 2, PD-223): the note was written by a newer editor schema than this app's bundle reads. The editor stays read-only and the note is left exactly as stored; the
 *   screen falls back to the read-only text with "Update DUDE to edit this note.". The ink messages (`ink-rect`, `ink-ack`, `ink-cancel`) are the wet layer's: until the native ink module
 *   exists (Milestone 971) they are accepted and ignored here.
 */

export const EDITOR_UNAVAILABLE_NOTICE = 'Editor unavailable, showing read-only text.';

export type EditorBannerCode = 'update-too-large' | 'doc-too-large' | 'apply-failed' | 'save-failed' | 'read-only' | 'malformed-frame';
export interface EditorBanner {
  readonly code: EditorBannerCode;
  readonly message: string;
  /** The owner must discard the change (and reload the note) before editing again. */
  readonly blocking: boolean;
}

export const BANNER_TEXT: Readonly<Record<EditorBannerCode, string>> = {
  'update-too-large': 'That change is too large to save (one change is at most 256 KiB). It was not saved and editing is paused. Discard it to reload the note as it was last saved.',
  'doc-too-large': 'This note has reached its size limit (4 MiB). The last change was not saved and editing is paused. Discard it to reload the note as it was last saved.',
  'apply-failed': 'A change could not be applied to the open note. Editing is paused. Discard to reload the note from this device.',
  'save-failed': 'The last change could not be saved on this device. Editing is paused. Discard to reload the note as it was last saved.',
  'read-only': 'This note is read-only, so the change was not saved.',
  'malformed-frame': 'The editor sent something this app could not read. If editing misbehaves, reopen the note.',
};

export interface EditorHostStatus {
  /** `waiting`: the page has not said `ready`. `open`: the editor holds the note. `unavailable`: use the read-only text instead (`unavailable` says why). */
  readonly phase: 'waiting' | 'open' | 'unavailable';
  readonly editable: boolean;
  readonly readOnlyReason: ReadOnlyReason | null;
  readonly saveState: BridgeSaveState;
  readonly banner: EditorBanner | null;
  /** When the last local update was stored (ISO), from the controller clock. */
  readonly lastSavedAt: string | null;
  readonly unavailable: string | null;
}

export type EditorHostReplica = Pick<MobileReplica, 'getItem' | 'materializeDoc' | 'appendLocalUpdate' | 'replaceDerived' | 'itemSaveStates' | 'onChange'>;

export type OpenAttachmentResult = { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string };

export interface EditorHostControllerOptions {
  readonly replica: EditorHostReplica;
  readonly itemId: string;
  readonly now?: () => Date;
  /** Delivers one frame to the WebView. */
  readonly post: (frame: string) => void;
  /** A wikilink to another item was tapped (the controller has asked the editor to flush first). */
  readonly openItem?: (itemId: string, blockId?: string) => void;
  /** The editor asked to view or download one of this note's attachments. */
  readonly openAttachment?: (attachmentId: string) => Promise<OpenAttachmentResult>;
  readonly onStatus?: (status: EditorHostStatus) => void;
  /** How long `requestSnapshot` waits for the editor to answer. */
  readonly snapshotTimeoutMs?: number;
}

export interface EditorHostController {
  /** Feed one raw frame from the WebView (`event.nativeEvent.data`). Never throws; resolves once the frame has been handled. */
  receive(raw: unknown): Promise<void>;
  status(): EditorHostStatus;
  subscribe(listener: (status: EditorHostStatus) => void): () => void;
  /** Asks the editor to flush and answer with its state (before the app backgrounds or the screen closes); true when it answered in time. */
  requestSnapshot(): Promise<boolean>;
  /** Drops a refused change and reloads the note from the replica (the web client's `discard`). */
  discard(): Promise<void>;
  /** The WebView failed to load or its process died: fall back to the read-only text. */
  webViewFailed(reason: string): void;
  dispose(): void;
}

const BATCH_BYTES = 1024 * 1024;
const OWN_FINGERPRINTS = 4000;

/** Length plus two 32-bit hashes: enough to recognise the numbered copy of an update this device wrote, without keeping its bytes. */
function fingerprint(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i]!, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) + bytes[i]!) >>> 0;
  }
  return `${bytes.length}:${a.toString(16)}:${b.toString(16)}`;
}

export function createEditorHostController(options: EditorHostControllerOptions): EditorHostController {
  const { replica, itemId } = options;
  const now = options.now ?? (() => new Date());
  const listeners = new Set<(status: EditorHostStatus) => void>();
  let current: EditorHostStatus = { phase: 'waiting', editable: false, readOnlyReason: null, saveState: 'saved-to-hub', banner: null, lastSavedAt: null, unavailable: null };
  let disposed = false;
  /** The newest numbered update the editor holds. */
  let appliedSeq = 0;
  /** Unsent local updates the editor holds, by op id. */
  let known = new Set<string>();
  /** Fingerprints of the bytes this editor produced. */
  const own = new Set<string>();
  let lastSentSaveState: BridgeSaveState | null = null;
  let waiters: Array<(answered: boolean) => void> = [];
  let queue: Promise<void> = Promise.resolve();
  let syncQueued = false;
  let stateQueued = false;
  let accessQueued = false;

  const setStatus = (patch: Partial<EditorHostStatus>): void => {
    const next = { ...current, ...patch };
    if ((Object.keys(next) as Array<keyof EditorHostStatus>).every(key => next[key] === current[key])) return;
    current = next;
    for (const listener of listeners) { try { listener(current); } catch { /* a listener never breaks the controller */ } }
    options.onStatus?.(current);
  };
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const run = queue.then(() => (disposed ? undefined : work()));
    queue = run.catch(() => undefined);
    return run.catch(() => undefined);
  };

  const send = (message: ToEditorMessage): boolean => {
    if (disposed) return false;
    const encoded = encodeToEditor(message);
    if (!encoded.ok) {
      if (message.type !== 'save-state') setBanner('malformed-frame');
      return false;
    }
    try { options.post(encoded.frame); } catch { return false; }
    return true;
  };

  const setBanner = (code: EditorBannerCode, blocking = false): void => {
    setStatus({ banner: { code, message: BANNER_TEXT[code], blocking } });
  };

  /** A refused change: the editor and the stored note differ, so editing stops and the save state reads `failed` until `discard`. */
  const block = (code: EditorBannerCode): void => {
    setBanner(code, true);
    setStatus({ editable: false });
    send({ type: 'set-read-only', readOnly: true });
    lastSentSaveState = 'failed';
    setStatus({ saveState: 'failed' });
    send({ type: 'save-state', state: 'failed' });
  };

  const pushSaveState = async (force = false): Promise<void> => {
    if (current.phase !== 'open') return;
    const state: BridgeSaveState = current.banner?.blocking === true ? 'failed' : (await replica.itemSaveStates([itemId]))[0]?.state ?? 'saved-to-hub';
    if (!force && state === lastSentSaveState) return;
    lastSentSaveState = state;
    setStatus({ saveState: state });
    send({ type: 'save-state', state });
  };

  /** Sends updates in order, in batches that fit one frame and the batch ceilings. */
  const sendUpdates = (parts: readonly Uint8Array[]): boolean => {
    let batch: Uint8Array[] = [];
    let size = 0;
    const flush = (): boolean => {
      if (batch.length === 0) return true;
      const ok = send({ type: 'remote-updates', updates: batch.map(bytesToBase64) });
      batch = [];
      size = 0;
      return ok;
    };
    for (const part of parts) {
      if (part.byteLength === 0) continue;
      if (part.byteLength > BRIDGE_UPDATE_CEILING_BYTES) { setBanner('apply-failed'); return false; }
      if (batch.length >= BRIDGE_MAX_BATCH_UPDATES || size + part.byteLength > BATCH_BYTES) { if (!flush()) return false; }
      batch.push(part);
      size += part.byteLength;
    }
    return flush();
  };

  const unavailable = (reason: string): void => {
    setStatus({ phase: 'unavailable', editable: false, unavailable: reason });
  };

  /** (Re)opens the note in the editor from the replica. Runs on every `ready` (a reloaded page asks again) and on `discard`. */
  const open = async (): Promise<void> => {
    const item = await replica.getItem(itemId);
    const doc: MaterializedDoc | null = item?.type === 'note' ? await replica.materializeDoc(itemId) : null;
    let access = editorAccess(item, doc);
    if (doc?.snapshot && doc.snapshot.byteLength > BRIDGE_STATE_CEILING_BYTES) access = { editable: false, reason: 'too-large' };
    if (item === null || item.type !== 'note' || access.reason === 'text-not-downloaded' || access.reason === 'too-large') {
      setStatus({ readOnlyReason: access.reason });
      return unavailable(access.reason ?? 'not-on-device');
    }
    const parts = [...(doc?.updates.map(u => u.bytes) ?? []), ...(doc?.pending.map(p => p.bytes) ?? [])];
    appliedSeq = doc?.lastSeq ?? 0;
    known = new Set(doc?.pending.map(p => p.opId) ?? []);
    lastSentSaveState = null;
    setStatus({ phase: 'open', editable: access.editable, readOnlyReason: access.reason, banner: null, unavailable: null });
    const sent = send({ type: 'init', itemId, readOnly: !access.editable, stateBase64: doc?.snapshot ? bytesToBase64(doc.snapshot) : '' }) && sendUpdates(parts);
    if (!sent) return unavailable('init-failed');
    await pushSaveState(true);
  };

  /** Hands the editor what sync stored since it last looked. */
  const syncRemote = async (): Promise<void> => {
    syncQueued = false;
    if (current.phase !== 'open') return;
    const doc = await replica.materializeDoc(itemId);
    if (doc === null) return;
    // A rebase beyond what the editor holds replaced the log it never saw with a snapshot: merge the snapshot first.
    if (doc.snapshot !== null && doc.baseSeq > appliedSeq) {
      if (doc.snapshot.byteLength > BRIDGE_STATE_CEILING_BYTES) return block('doc-too-large');
      if (!send({ type: 'remote-state', stateBase64: bytesToBase64(doc.snapshot) })) return;
      appliedSeq = doc.baseSeq;
    }
    const fresh = doc.updates.filter(u => u.seq > appliedSeq);
    // The numbered copy of an update this device wrote is already in the editor.
    const foreign = fresh.filter(u => !own.has(fingerprint(u.bytes)));
    const unseenPending = doc.pending.filter(p => !known.has(p.opId));
    if (fresh.length > 0) appliedSeq = fresh[fresh.length - 1]!.seq;
    for (const p of unseenPending) known.add(p.opId);
    if (foreign.length > 0 || unseenPending.length > 0) sendUpdates([...foreign.map(u => u.bytes), ...unseenPending.map(p => p.bytes)]);
  };

  const refreshAccess = async (): Promise<void> => {
    accessQueued = false;
    if (current.phase !== 'open') return;
    const item = await replica.getItem(itemId);
    if (item === null) return unavailable('not-on-device');
    const access = editorAccess(item, { snapshot: null });
    const editable = access.editable && current.banner?.blocking !== true;
    if (editable !== current.editable || access.reason !== current.readOnlyReason) {
      setStatus({ editable, readOnlyReason: access.reason });
      send({ type: 'set-read-only', readOnly: !editable });
    }
  };

  const onUpdate = async (message: Extract<ToNativeMessage, { type: 'update' }>): Promise<void> => {
    if (current.phase !== 'open') return;
    if (current.banner?.blocking === true) return;
    if (!current.editable) {
      send({ type: 'set-read-only', readOnly: true });
      return setBanner('read-only');
    }
    let bytes: Uint8Array;
    try { bytes = base64ToBytes(message.updateBase64); } catch { return block('apply-failed'); }
    try {
      const result = await replica.appendLocalUpdate(itemId, bytes, {
        derived: { passages: message.passages.map(p => ({ blockId: p.blockId, kind: p.fieldKind, text: p.text })), links: message.links },
      });
      known.add(result.opId);
      own.add(fingerprint(bytes));
      if (own.size > OWN_FINGERPRINTS) own.delete(own.values().next().value as string);
    } catch (error) {
      if (error instanceof ReplicaError && error.code === 'update-too-large') return block('update-too-large');
      return block('save-failed');
    }
    setStatus({ lastSavedAt: now().toISOString() });
    send({ type: 'ack', seq: message.seq });
    await pushSaveState(true);
  };

  const onDerived = async (message: Extract<ToNativeMessage, { type: 'derived' | 'snapshot' }>): Promise<void> => {
    try {
      await replica.replaceDerived(itemId, { passages: message.passages.map(p => ({ blockId: p.blockId, kind: p.fieldKind, text: p.text })), links: message.links });
    } catch { /* the note left the replica: nothing to derive for */ }
  };

  const onEditorError = (code: BridgeErrorCode): void => {
    switch (code) {
      case 'update-too-large': return block('update-too-large');
      case 'doc-too-large': return block('doc-too-large');
      case 'apply-failed': return block('apply-failed');
      case 'init-failed':
      case 'unsupported-version': return unavailable(code);
      case 'malformed-frame': return setBanner('malformed-frame');
    }
  };

  /** The editor opened the note read-only because its schema is newer than this bundle's: stop editing, tell the editor to stay read-only, and show the read-only text. */
  const onUpdateRequired = (): void => {
    if (current.phase === 'waiting') return;
    send({ type: 'set-read-only', readOnly: true });
    setStatus({ readOnlyReason: 'update-required' });
    unavailable('update-required');
  };

  const navigate = async (message: Extract<ToNativeMessage, { type: 'open-link' }>): Promise<void> => {
    if (!options.openItem) return;
    // Let the editor flush its last keystrokes into storage before the screen changes.
    await controller.requestSnapshot();
    options.openItem(message.targetItemId, message.targetBlockId);
  };

  const attach = async (message: Extract<ToNativeMessage, { type: 'request-attachment' }>): Promise<void> => {
    let result: OpenAttachmentResult;
    try { result = options.openAttachment ? await options.openAttachment(message.attachmentId) : { ok: false, reason: 'Attachments cannot be opened here.' }; } catch { result = { ok: false, reason: 'The file could not be opened.' }; }
    send(result.ok ? { type: 'attachment-result', requestId: message.requestId, ok: true, url: result.url.slice(0, 2048) } : { type: 'attachment-result', requestId: message.requestId, ok: false, reason: result.reason.slice(0, 512) });
  };

  const unsubscribe = replica.onChange(change => {
    if (disposed || current.phase !== 'open') return;
    // Only the note body is this editor's document: a canvas or an annotation layer of the same item (PD-218) changes without touching it. An absent `docId` is the body.
    const mine = change.kind === 'doc' && change.itemId === itemId && (change.docId === undefined || change.docId === noteBodyDocId(itemId));
    if (mine && !syncQueued) { syncQueued = true; void enqueue(syncRemote); }
    if (change.kind === 'items' && (change.itemIds.length === 0 || change.itemIds.includes(itemId)) && !accessQueued) { accessQueued = true; void enqueue(refreshAccess); }
    if ((mine || change.kind === 'outbox' || change.kind === 'items' || change.kind === 'state') && !stateQueued) { stateQueued = true; void enqueue(async () => { stateQueued = false; await pushSaveState(); }); }
  });

  const controller: EditorHostController = {
    receive(raw) {
      if (disposed) return Promise.resolve();
      const parsed = parseToNative(raw);
      if (!parsed.ok) {
        // `detail` starts with the frame type for a payload or frame size refusal, so the banner says which ceiling it was.
        if (parsed.reason === 'unsupported-version') { unavailable('unsupported-version'); return Promise.resolve(); }
        if (parsed.reason === 'payload-too-large' || parsed.reason === 'frame-too-large') {
          if (current.phase === 'open') block(/^update\b/.test(parsed.detail) ? 'update-too-large' : 'doc-too-large');
        } else if (current.phase === 'open') setBanner('malformed-frame');
        return Promise.resolve();
      }
      const message = parsed.message;
      switch (message.type) {
        case 'ready':
          if (message.protocol !== BRIDGE_PROTOCOL_VERSION) { unavailable('unsupported-version'); return Promise.resolve(); }
          return enqueue(open);
        case 'update': return enqueue(() => onUpdate(message));
        case 'derived': return enqueue(() => onDerived(message));
        case 'snapshot':
          return enqueue(async () => {
            await onDerived(message);
            const answered = waiters;
            waiters = [];
            for (const resolve of answered) resolve(true);
          });
        case 'error': return enqueue(async () => onEditorError(message.code));
        case 'update-required': return enqueue(async () => onUpdateRequired());
        case 'ink-rect':
        case 'ink-ack':
        case 'ink-cancel': return Promise.resolve();
        // These two wait on the editor or the network, so they run beside the queue (an update behind them must still be stored).
        case 'open-link': return navigate(message);
        case 'request-attachment': return attach(message);
      }
    },
    status: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    requestSnapshot() {
      if (disposed || current.phase !== 'open') return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => { waiters = waiters.filter(w => w !== done); resolve(false); }, options.snapshotTimeoutMs ?? 3000);
        const done = (answered: boolean): void => { clearTimeout(timer); resolve(answered); };
        waiters.push(done);
        if (!send({ type: 'request-snapshot' })) done(false);
      });
    },
    discard() {
      return enqueue(async () => {
        if (current.phase === 'waiting') return;
        await open();
      });
    },
    webViewFailed(reason) {
      if (!disposed) unavailable(reason);
    },
    dispose() {
      disposed = true;
      unsubscribe();
      for (const resolve of waiters) resolve(false);
      waiters = [];
      listeners.clear();
    },
  };
  return controller;
}
