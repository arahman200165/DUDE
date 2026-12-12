import { computed, signal, type Signal } from '@angular/core';
import * as Y from 'yjs';
import { INITIAL_SAVE_STATUS, type SaveStatus } from '@dude-devtools/savesphere/save-state';
import { AnnotationLayer } from '@dude-devtools/savesphere-pdf/annotations';
import { ANNOTATION_LOCAL_ORIGIN, LAYER_NOTICE, decideLayerBinding, sha256Hex } from '@dude-devtools/savesphere-pdf/viewer';
import { SaveSphereDocSession, type SaveSphereDocConnection } from '../doc-session';
import type { SaveSphereDocTransport } from '../savesphere-doc-transport';
import { mapSaveSphereError } from '../savesphere-errors';
import type { SaveSpherePort } from '../savesphere.port';
import {
  ANNOTATIONS_LAYER_FAILED, ANNOTATIONS_NEED_SECURE_CONTEXT, ANNOTATIONS_UNAVAILABLE_ON_HOST, annotationSyncChip, type AnnotationSyncChip,
} from './savesphere-pdf-annotation-status';

/**
 * The state of the annotation layer of the PDF on screen: `checking` while the layer is registered and bound, `ready` once there is a document session, and otherwise why there is none. `mismatch`, `unavailable`
 * and `failed` all leave the PDF readable and the tools off, with a sentence.
 */
export type AnnotationAvailability =
  | { readonly kind: 'checking' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'unavailable' | 'mismatch' | 'failed'; readonly message: string };

export interface AnnotationSessionDeps {
  readonly port: SaveSpherePort;
  readonly transport: SaveSphereDocTransport;
  /** `crypto.subtle.digest`, or undefined on an insecure page. */
  readonly digest: ((algorithm: 'SHA-256', data: Uint8Array) => Promise<ArrayBuffer>) | undefined;
  /** Annotation and stroke ID source (default `crypto.randomUUID`, the UUID without dashes would do too: IDs are `A-Za-z0-9_-`, 1 to 40). */
  readonly newId?: () => string;
  /** The ink controller's origin, so the ink writes of the page tools are the layer's `inkLayer`. */
  readonly inkOrigin: object;
}

/** `crypto.randomUUID()` is 36 characters of `0-9a-f-`, inside the model's ID alphabet and length. */
const randomId = (): string => globalThis.crypto.randomUUID();

/**
 * One PDF's annotation layer for the reader (32-SS4, Milestone 978, PD-218, PD-226): hashes the bytes (WebCrypto), asks the Hub to get or register the layer of this attachment, refuses a layer that is not the one
 * of these exact bytes, and opens its `pdf-annotations` document over the same document socket the note editor uses (`SaveSphereDocSession` with a `docId`). It never reads or writes the blob store: the
 * only network calls are the layer registration and the document socket. Construct it in the lazy reader; it holds a socket until `destroy()`.
 */
export class SaveSphereAnnotationSession {
  private readonly availabilityState = signal<AnnotationAvailability>({ kind: 'checking' });
  private docSession: SaveSphereDocSession | null = null;
  private yDoc: Y.Doc | null = null;
  private destroyed = false;

  readonly availability: Signal<AnnotationAvailability> = this.availabilityState.asReadonly();
  /** The annotation layer (annotation origin) and the same document under the ink controller's origin; null until `ready`. */
  layer: AnnotationLayer | null = null;
  inkLayer: AnnotationLayer | null = null;

  /** The sync chip (empty text while there is no session). */
  readonly chip = computed<AnnotationSyncChip | null>(() => {
    const session = this.docSession;
    return session === null || this.availabilityState().kind !== 'ready' ? null : annotationSyncChip({ connection: session.connection(), save: session.saveStatus() });
  });

  constructor(private readonly deps: AnnotationSessionDeps) {}

  get connection(): Signal<SaveSphereDocConnection> | null {
    return this.docSession?.connection ?? null;
  }

  get saveStatus(): Signal<SaveStatus> {
    return this.docSession?.saveStatus ?? signal(INITIAL_SAVE_STATUS).asReadonly();
  }

  /** The annotations may be written now: the layer is bound to these bytes and the Hub link is live. */
  get writable(): Signal<boolean> {
    return this.docSession?.writable ?? signal(false).asReadonly();
  }

  /** The quiet notice that the layer is this file's and no other's (shown once a layer is open). */
  readonly notice = LAYER_NOTICE;

  /**
   * Registers and opens the layer. The digest of the bytes starts before anything else is awaited, so the caller may hand the buffer to pdf.js (which transfers it) right after calling this.
   */
  async open(input: { itemId: string; attachmentId: string; bytes: Uint8Array }): Promise<void> {
    const { port, digest } = this.deps;
    if (port.ensureAnnotationLayer === undefined) return this.settle({ kind: 'unavailable', message: ANNOTATIONS_UNAVAILABLE_ON_HOST });
    if (digest === undefined) return this.settle({ kind: 'unavailable', message: ANNOTATIONS_NEED_SECURE_CONTEXT });
    const hashing = sha256Hex(input.bytes, digest);
    try {
      const [bytesSha256, layer] = await Promise.all([hashing, port.ensureAnnotationLayer(input.itemId, input.attachmentId)]);
      if (this.destroyed) return;
      const binding = decideLayerBinding({ attachmentId: input.attachmentId, bytesSha256, layer: { docId: layer.docId, sourceSha256: layer.sourceSha256 } });
      if (binding.kind === 'mismatch') return this.settle({ kind: 'mismatch', message: binding.message });
      const doc = new Y.Doc();
      const newId = this.deps.newId ?? randomId;
      this.yDoc = doc;
      this.layer = new AnnotationLayer(doc, { origin: ANNOTATION_LOCAL_ORIGIN, newId });
      this.inkLayer = new AnnotationLayer(doc, { origin: this.deps.inkOrigin, newId });
      this.docSession = new SaveSphereDocSession({ itemId: input.itemId, docId: binding.docId, doc, transport: this.deps.transport });
      this.settle({ kind: 'ready' });
    } catch (error) {
      if (this.destroyed) return;
      const mapped = mapSaveSphereError(error);
      this.settle({ kind: 'failed', message: mapped.kind === 'unreachable' || mapped.kind === 'unauthorized' ? mapped.message : ANNOTATIONS_LAYER_FAILED });
    }
  }

  private settle(next: AnnotationAvailability): void {
    if (!this.destroyed) this.availabilityState.set(next);
  }

  /** Sends what is waiting and closes the socket. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.docSession?.destroy();
    this.docSession = null;
    this.layer = null;
    this.inkLayer = null;
    this.yDoc?.destroy();
    this.yDoc = null;
  }
}
