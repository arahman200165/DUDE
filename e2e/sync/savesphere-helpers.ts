import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { captureUpdates, collectBlocks, blockIdOf, contentFragment, createNoteDoc, extractFromDoc } from '@dude-devtools/savesphere-doc';
import type { HubTarget } from '../hub/hub-helpers';
import { SimulatedDevice } from '../hub/hub-helpers';
import { createFsBlobStore } from '../../apps/device-agent/src/savesphere/blob-store';
import { createSaveSphereReplica } from '../../apps/device-agent/src/savesphere/replica';
import type { SaveSphereReplica } from '../../apps/device-agent/src/savesphere/replica';
import { openReplicaDatabase, REPLICA_DB_FILE } from '../../apps/device-agent/src/savesphere/replica-db';
import { createManagerHubPort } from '../../apps/device-agent/src/savesphere/replica-hub-port';
import { createReplicaSyncDriver } from '../../apps/device-agent/src/savesphere/replica-sync';
import type { ReplicaSyncDriver, ReplicaSyncStatus, SaveSphereHubPort } from '../../apps/device-agent/src/savesphere/replica-sync';
import type { DerivedData } from '../../apps/device-agent/src/savesphere/replica-types';
import { newPairingString } from './sync-helpers';

/**
 * Two desktop Agent replicas against one real Hub (32-SS2, Milestone 879). Each {@link ReplicaDevice} is what the Agent's `replica-runtime` owns, minus
 * the Electron shell: a real `savesphere-replica.db` and file blob store in its own directory, the real `createReplicaSyncDriver` over the REAL typed
 * `@dude-devtools/api-client` (`createManagerHubPort`, the same plug point the Agent uses, fed by a simulated device's token), and a test stand-in for the renderer's
 * Yjs applier (`RendererDoc`: it turns a Y.Doc edit into the opaque update plus derived passages the Agent stores, and applies what the Agent hands back).
 * Nothing here calls `syncOnce` by itself: a device is "offline" for as long as the spec does not sync it.
 */

/**
 * A shared edit clock for every device: wall-clock time, made strictly increasing, so an edit made later in the spec always carries a later `at`, whichever
 * device made it, and never one from the Hub's future. (The Hub compares these stamps for last-writer-wins.)
 */
export interface EditClock {
  now(): Date;
}
export function createEditClock(): EditClock {
  let last = 0;
  return { now: () => new Date((last = Math.max(last + 1, Date.now()))) };
}

export interface Faults {
  /** The next N metadata pushes reach the Hub and are applied, but the reply is lost (a dropped connection after the Hub committed). */
  loseOpAck: number;
  /** The next N document pushes reach the Hub, the reply is lost. */
  loseDocAck: number;
}

/** The derived data the renderer sends with every append: the Hub's own `extractFromDoc`, clamped like the web applier. */
export function deriveFromDoc(doc: Y.Doc): DerivedData {
  const extracted = extractFromDoc(doc);
  return {
    passages: extracted.passages.map((p) => ({ blockId: p.blockId, kind: p.fieldKind, text: p.text })),
    links: extracted.links.map((l) => ({ blockId: l.blockId, targetItemId: l.targetItemId, ...(l.targetBlockId === undefined ? {} : { targetBlockId: l.targetBlockId }), ...(l.label === undefined ? {} : { label: l.label }) })),
  };
}

/** What two documents must share to be "the same note": the passages (block id and text, in order) and the block id list. */
export interface NoteShape {
  passages: Array<{ blockId: string; text: string }>;
  blockIds: string[];
  text: string;
}
export function shapeOf(doc: Y.Doc): NoteShape {
  const passages = extractFromDoc(doc).passages.map((p) => ({ blockId: p.blockId, text: p.text }));
  return { passages, blockIds: collectBlocks(contentFragment(doc)).map((b) => blockIdOf(b.element) ?? ''), text: passages.map((p) => p.text).join('\n') };
}

/** A document built from the Hub's own merged state (base64 `state` of `saveSphereGetDoc`). */
export function docFromState(state: string): Y.Doc {
  const doc = createNoteDoc();
  Y.applyUpdate(doc, new Uint8Array(Buffer.from(state, 'base64')));
  return doc;
}

export class ReplicaDevice {
  readonly renderers = new Map<string, Y.Doc>();
  readonly faults: Faults = { loseOpAck: 0, loseDocAck: 0 };
  /** Every status `syncOnce` returned, in order. */
  readonly statuses: ReplicaSyncStatus[] = [];
  replica!: SaveSphereReplica;
  driver!: ReplicaSyncDriver;
  private opened = false;

  private constructor(readonly name: string, readonly device: SimulatedDevice, readonly dir: string, private readonly clock: EditClock) {}

  /** Enrolls a new device with the Hub (a real pairing code, signature and token exchange) and opens its replica directory. It has NOT turned SaveSphere on. */
  static async enroll(name: string, target: HubTarget, clock: EditClock, root: string): Promise<ReplicaDevice> {
    const device = new SimulatedDevice(target);
    await device.enroll(await newPairingString(target), `Desktop ${name}`);
    const dir = path.join(root, `replica-${name}`);
    mkdirSync(dir, { recursive: true });
    const made = new ReplicaDevice(name, device, dir, clock);
    made.open();
    return made;
  }

  get deviceId(): string {
    return this.device.deviceId;
  }

  get dbFile(): string {
    return path.join(this.dir, REPLICA_DB_FILE);
  }

  /** Opens `savesphere-replica.db` and builds the replica and driver. Idempotent. */
  open(): void {
    if (this.opened) return;
    const opened = openReplicaDatabase(this.dir, { now: () => this.clock.now() });
    if (opened.status !== 'ready') throw new Error(`${this.name}: the replica database is ${opened.status}: ${opened.message}`);
    this.replica = createSaveSphereReplica({ db: opened.db, blobs: createFsBlobStore(path.join(this.dir, 'blobs')), now: () => this.clock.now() });
    const base = createManagerHubPort({ deviceCall: (fn) => this.device.call(fn) });
    const port: SaveSphereHubPort = {
      ...base,
      pushOps: async (ops) => {
        const response = await base.pushOps(ops);
        if (this.faults.loseOpAck > 0) {
          this.faults.loseOpAck--;
          throw new Error('connection reset after the Hub applied the batch');
        }
        return response;
      },
      pushDocUpdates: async (itemId, updates) => {
        const response = await base.pushDocUpdates(itemId, updates);
        if (this.faults.loseDocAck > 0) {
          this.faults.loseDocAck--;
          throw new Error('connection reset after the Hub applied the document batch');
        }
        return response;
      },
    };
    this.driver = createReplicaSyncDriver({ replica: this.replica, hub: port, now: () => this.clock.now() });
    this.renderers.clear();
    this.opened = true;
  }

  /** Closes the database handle without any shutdown protocol (an Agent that died): the next `open` starts from what is on disk. */
  closeDb(): void {
    if (!this.opened) return;
    this.replica.close();
    this.opened = false;
  }

  restart(): void {
    this.closeDb();
    this.open();
  }

  /** One real sync run (never throws): the status says what happened. */
  async trySync(): Promise<ReplicaSyncStatus> {
    const status = await this.driver.syncOnce();
    this.statuses.push(status);
    if (status.error === null) this.refresh();
    return status;
  }

  /** One real sync run that must finish cleanly; the renderer then applies what the Agent holds and re-derives stale passages. */
  async sync(): Promise<ReplicaSyncStatus> {
    const status = await this.trySync();
    if (status.error !== null || status.outcome !== 'ok') throw new Error(`${this.name}: sync ended ${status.outcome}: ${JSON.stringify(status.error)}`);
    return status;
  }

  /** Syncs until nothing is left to send or fetch (an op's acknowledgement can unlock a document push that unlocks a pull). */
  async settle(maxRuns = 6): Promise<ReplicaSyncStatus> {
    let status = await this.sync();
    for (let run = 1; run < maxRuns && (this.replica.hasPendingChanges() || status.moreToDo); run++) status = await this.sync();
    return status;
  }

  // ---- the renderer's side ---------------------------------------------------------------------------------------------------------------

  /** Opens the note: a fresh Y.Doc built from the Agent's snapshot, numbered updates and pending edits (what the applier does on open). */
  openDoc(itemId: string): Y.Doc {
    const doc = this.renderers.get(itemId) ?? createNoteDoc();
    this.renderers.set(itemId, doc);
    this.applyStored(itemId, doc);
    return doc;
  }

  private applyStored(itemId: string, doc: Y.Doc): void {
    const stored = this.replica.materializeDoc(itemId);
    if (stored === null) return;
    doc.transact(() => {
      if (stored.snapshot !== null) Y.applyUpdate(doc, stored.snapshot);
      for (const entry of stored.updates) Y.applyUpdate(doc, entry.bytes);
      for (const entry of stored.pending) Y.applyUpdate(doc, entry.bytes);
    }, 'remote');
  }

  /** A local edit: every transaction becomes one opaque update with the derived passages, exactly as `ReplicaDocApplier` appends it. */
  edit(itemId: string, change: (fragment: Y.XmlFragment) => void): void {
    const doc = this.openDoc(itemId);
    for (const update of captureUpdates(doc, () => change(contentFragment(doc)))) {
      this.replica.appendLocalUpdate(itemId, update, { derived: deriveFromDoc(doc) });
    }
  }

  /** After a sync: apply the Hub's updates to every open note, then re-derive the notes the Agent says are stale (`savesphere.doc.stale`). */
  refresh(): void {
    for (const itemId of this.renderers.keys()) this.openDoc(itemId);
    for (const itemId of this.replica.staleDerivedDocs()) {
      const doc = this.renderers.get(itemId) ?? this.openDoc(itemId);
      this.replica.replaceDerived(itemId, deriveFromDoc(doc));
    }
  }

  /**
   * Syncs (a real run each time) until `ready` holds, or fails after `timeoutMs`. A body edit reaches another device through the Hub's `doc` feed row,
   * which the Hub writes when its materializer runs a moment (750 ms of quiet) after the last update, so a device that syncs at once has nothing to pull yet.
   */
  async syncUntil(describe: string, ready: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.sync();
      if (await ready()) return;
      if (Date.now() > deadline) throw new Error(`${this.name}: still waiting for ${describe} after ${timeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  shape(itemId: string): NoteShape {
    return shapeOf(this.openDoc(itemId));
  }

  /** What a restarted renderer sees: a brand-new document built only from the Agent's bytes (snapshot, numbered updates, pending). */
  freshShape(itemId: string): NoteShape {
    const doc = createNoteDoc();
    this.applyStored(itemId, doc);
    return shapeOf(doc);
  }

  dispose(): void {
    this.closeDb();
  }
}

/** A temporary directory for the whole spec (the Hub's data and both replicas). */
export function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'dude-sync-e2e-savesphere-'));
}

export function removeRoot(root: string): void {
  try {
    if (root !== '') rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch {
    // A leftover temp directory is harmless.
  }
}
