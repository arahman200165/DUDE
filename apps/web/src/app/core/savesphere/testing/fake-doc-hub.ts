import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { COLLAB_FRAME_SYNC, decodeFrame, encodeFrame } from '@dude-devtools/collab-doc/frames';
import type { SaveSphereDocErrorCode } from '@dude-devtools/contracts/hub';
import type { SaveSphereDocLink, SaveSphereDocLinkControl, SaveSphereDocLinkDown, SaveSphereDocLinkEvents, SaveSphereDocTransport } from '../savesphere-doc-transport';

const sync = (write: (encoder: encoding.Encoder) => void): Uint8Array => {
  const encoder = encoding.createEncoder();
  write(encoder);
  return encoding.toUint8Array(encoder);
};

export interface FakeDocHubLimits {
  /** Largest update the Hub applies (the real one: 256 KiB). */
  update: number;
  /** Largest document state the Hub keeps (the real one: 4 MiB). */
  state: number;
}

/** One browser socket to the fake Hub. */
export class FakeDocConnection {
  readonly sent: Array<{ control?: SaveSphereDocLinkControl; frameBytes?: number }> = [];
  open = false;
  itemId: string | null = null;
  stopped = false;
  reconnects = 0;
  private toClient: Array<() => void> = [];
  private toHub: Array<() => void> = [];

  constructor(private readonly hub: FakeDocHub, private readonly events: SaveSphereDocLinkEvents) {}

  readonly link: SaveSphereDocLink = {
    sendControl: (message) => {
      if (!this.open) return;
      this.sent.push({ control: message });
      this.toHub.push(() => this.hub.receiveControl(this, message));
    },
    sendFrame: (frame) => {
      if (!this.open) return;
      this.sent.push({ frameBytes: frame.byteLength });
      this.toHub.push(() => this.hub.receiveFrame(this, frame));
    },
    reconnectNow: () => {
      this.reconnects += 1;
      if (!this.open && this.hub.reachable) this.hub.connect(this);
    },
    stop: () => {
      this.stopped = true;
      this.open = false;
    },
  };

  /** The Hub (or the socket layer) delivers to the page. */
  deliver(run: (events: SaveSphereDocLinkEvents) => void): void {
    if (this.open) this.toClient.push(() => run(this.events));
  }

  /** Delivers everything queued in both directions until nothing is in flight. */
  pump(): void {
    for (let guard = 0; guard < 10_000; guard += 1) {
      const next = this.toHub.shift() ?? this.toClient.shift();
      if (!next) return;
      next();
    }
    throw new Error('fake doc hub did not settle');
  }

  hasQueued(): boolean {
    return this.toHub.length > 0 || this.toClient.length > 0;
  }

  reset(): void {
    this.toClient = [];
    this.toHub = [];
  }

  down(down: SaveSphereDocLinkDown): void {
    this.open = false;
    this.itemId = null;
    this.reset();
    this.events.down(down);
  }

  welcome(): void {
    this.open = true;
    this.events.welcome();
  }
}

/**
 * An in-memory stand-in for the Hub's document socket (`apps/hub/src/savesphere/docs/doc-socket.ts`), built on the same y-protocols calls: `open` answers
 * `opened {seq}` and sync step 1, a client step 1 gets the diff as step 2, a client step 2 or update is applied, numbered and acknowledged (`duplicate`
 * when it changed nothing, at the current number), and relayed to the other sockets on the item; an update over a ceiling is a typed `doc-error`. Delivery
 * is queued, never re-entrant: `pump()` runs every socket until nothing is in flight.
 */
export class FakeDocHub {
  readonly doc = new Y.Doc();
  seq = 0;
  reachable = true;
  limits: FakeDocHubLimits = { update: Number.POSITIVE_INFINITY, state: Number.POSITIVE_INFINITY };
  readonly connections: FakeDocConnection[] = [];
  /** Doc errors the Hub sent, in order. */
  readonly refused: SaveSphereDocErrorCode[] = [];
  /** Set to an error to make the next `open` fail with it. */
  failOpenWith: SaveSphereDocErrorCode | null = null;

  /** A transport whose every `start` is a new socket to this Hub. */
  readonly transport: SaveSphereDocTransport = {
    start: (events) => {
      const connection = new FakeDocConnection(this, events);
      this.connections.push(connection);
      if (this.reachable) this.connect(connection);
      else connection.down({ kind: 'retry' });
      return connection.link;
    },
  };

  connect(connection: FakeDocConnection): void {
    connection.welcome();
  }

  /** Drop every socket (the network went away); each page sees a `retry` down and keeps its Y.Doc. */
  drop(): void {
    this.reachable = false;
    for (const connection of this.connections) if (connection.open) connection.down({ kind: 'retry' });
  }

  /** The network is back: every dropped socket reconnects (the adapter's backoff firing). */
  restore(): void {
    this.reachable = true;
    for (const connection of this.connections) if (!connection.open && !connection.stopped) this.connect(connection);
  }

  pump(): void {
    for (let guard = 0; guard < 10_000; guard += 1) {
      const busy = this.connections.filter((connection) => connection.hasQueued());
      if (busy.length === 0) return;
      for (const connection of busy) connection.pump();
    }
    throw new Error('fake doc hub did not settle');
  }

  receiveControl(connection: FakeDocConnection, message: SaveSphereDocLinkControl): void {
    if (message.type === 'close') {
      connection.itemId = null;
      return;
    }
    if (this.failOpenWith !== null) {
      const code = this.failOpenWith;
      this.failOpenWith = null;
      this.refused.push(code);
      connection.deliver((events) => events.control({ type: 'doc-error', channel: message.channel, code }));
      return;
    }
    connection.itemId = message.item;
    connection.deliver((events) => events.control({ type: 'opened', channel: message.channel, item: message.item, seq: this.seq }));
    connection.deliver((events) => events.frame(encodeFrame(message.channel, COLLAB_FRAME_SYNC, sync((encoder) => syncProtocol.writeSyncStep1(encoder, this.doc)))));
  }

  receiveFrame(connection: FakeDocConnection, data: Uint8Array): void {
    const frame = decodeFrame(data);
    if (frame === null || connection.itemId === null) return;
    const decoder = decoding.createDecoder(frame.payload);
    const type = decoding.readVarUint(decoder);
    const body = decoding.readVarUint8Array(decoder);
    if (type === syncProtocol.messageYjsSyncStep1) {
      connection.deliver((events) => events.frame(encodeFrame(frame.channel, COLLAB_FRAME_SYNC, sync((encoder) => {
        encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
        encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(this.doc, body));
      }))));
      return;
    }
    if (body.byteLength > this.limits.update) return this.refuse(connection, frame.channel, 'update-too-large');
    const before = Y.encodeStateVector(this.doc);
    const trial = new Y.Doc();
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(this.doc));
    Y.applyUpdate(trial, body);
    if (Y.encodeStateAsUpdate(trial).byteLength > this.limits.state) return this.refuse(connection, frame.channel, 'doc-too-large');
    Y.applyUpdate(this.doc, body, connection);
    const duplicate = Y.encodeStateVector(this.doc).every((byte, index) => byte === before[index]) && Y.encodeStateVector(this.doc).length === before.length;
    if (!duplicate) this.seq += 1;
    const seq = this.seq;
    connection.deliver((events) => events.control({ type: 'ack', channel: frame.channel, seq, duplicate }));
    if (duplicate) return;
    const relay = sync((encoder) => syncProtocol.writeUpdate(encoder, body));
    for (const other of this.connections) {
      if (other !== connection && other.open && other.itemId === connection.itemId) other.deliver((events) => events.frame(encodeFrame(1, COLLAB_FRAME_SYNC, relay)));
    }
  }

  private refuse(connection: FakeDocConnection, channel: number, code: SaveSphereDocErrorCode): void {
    this.refused.push(code);
    connection.deliver((events) => events.control({ type: 'doc-error', channel, code }));
  }
}
