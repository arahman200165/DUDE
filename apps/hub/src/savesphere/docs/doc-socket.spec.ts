import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import Value from 'typebox/value';
import { WebSocket } from 'ws';
import { COLLAB_FRAME_AWARENESS, COLLAB_FRAME_SYNC, decodeFrame, encodeFrame } from '@dude-devtools/collab-doc';
import {
  HUB_SAVESPHERE_DOC_PATH, REALTIME_CLOSE_CODES, SAVESPHERE_DOC_ERROR_CODES, SAVESPHERE_DOC_MAX_CHANNELS, SAVESPHERE_DOC_MAX_FRAME_BYTES, SaveSphereDocServerControl,
} from '@dude-devtools/contracts/hub';
import { DOC_UPDATE_CEILING_BYTES, extractFromDoc } from '@dude-devtools/savesphere-doc';
import { createSession } from '../../auth/sessions.js';
import { ensureLayout } from '../../config/data-dir.js';
import { openSaveSphereDb } from '../../savesphere-db/open.js';
import type { SaveSphereDb } from '../../savesphere-db/open.js';
import { audit, listAudit } from '../../security/audit.js';
import { startAuthHub } from '../../server/auth-test-helpers.js';
import type { AuthHub, Signed } from '../../server/auth-test-helpers.js';
import { enrolled } from '../../server/device-test-helpers.js';
import { tempDir } from '../../server/test-helpers.js';
import type { DocStore } from './doc-store.js';
import { createHubSaveSphere } from './wire.js';
import { addParagraph, replica } from './doc-test-helpers.js';

type Msg = Record<string, any>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate: () => boolean, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (predicate()) return true; await sleep(10); }
  return predicate();
}

const HELLO = { type: 'hello', protocolVersion: 3, minHubProtocol: 1 };
const STATE_LIMIT = 6000;
const everySeen: Msg[] = [];

interface Peer {
  ws: WebSocket;
  controls: Msg[];
  frames: Array<{ channel: number; kind: number; payload: Uint8Array }>;
  docs: Map<number, Y.Doc>;
  closed: Promise<number>;
  send(message: unknown): void;
  sendSync(channel: number, message: Uint8Array): void;
  next(predicate: (m: Msg) => boolean, ms?: number): Promise<Msg>;
  /** Opens an item and runs the handshake with a local document (optionally one that already holds state). */
  open(channel: number, item: string, doc?: Y.Doc, docId?: string): Promise<Msg>;
  destroy(): void;
}

describe('SaveSphere document socket (/api/v1/savesphere/doc)', () => {
  let h: AuthHub;
  let owner: Signed;
  let sdb: SaveSphereDb;
  let store: DocStore;
  const peers: Peer[] = [];

  beforeAll(async () => {
    const root = tempDir('hub-docsocket-');
    const opened = openSaveSphereDb(ensureLayout(root));
    if (opened.status !== 'ready') throw new Error('savesphere.db not ready');
    sdb = opened.store;
    store = createHubSaveSphere({ db: sdb.db, hubDb: () => h.hub.hub.db, auditWriter: (input) => audit(h.hub.hub.db, input), limits: { stateBytes: STATE_LIMIT } }).docs;
    h = await startAuthHub({ dataRoot: root, saveSphereDocs: { store, socket: { helloTimeoutMs: 400, rateLimit: { max: 200, windowMs: 10_000, maxBytes: 8 * 1024 * 1024 } } } });
    owner = await h.signIn();
  });
  afterEach(async () => {
    for (const p of peers.splice(0)) p.destroy();
    await waitUntil(() => h.hub.app.saveSphereDocSockets.connectionCount() === 0);
  });
  afterAll(async () => {
    for (const p of peers) p.destroy();
    await h.close();
    store.dispose();
    sdb.close();
  });

  const url = (hub: AuthHub = h): string => `wss://127.0.0.1:${hub.hub.port}${HUB_SAVESPHERE_DOC_PATH}`;
  const ownerHeaders = (s: Signed = owner): Record<string, string> => ({ cookie: `__Host-dude_session=${s.cookie}`, origin: `https://127.0.0.1:${h.hub.port}` });
  const bearerHeaders = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
  const note = (id: string, type = 'note'): string => {
    sdb.db.prepare('INSERT INTO items(id, type, title, created_at, updated_at) VALUES(?, ?, ?, ?, ?)').run(id, type, 't', new Date().toISOString(), new Date().toISOString());
    return id;
  };

  function refused(headers: Record<string, string>, hub: AuthHub = h): Promise<number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url(hub), { ca: hub.hub.tls.certPem, headers });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.on('open', () => { ws.close(); reject(new Error('upgrade was accepted')); });
      ws.on('error', () => { /* unexpected-response also fires */ });
    });
  }

  function connect(headers: Record<string, string>, hub: AuthHub = h): Promise<Peer> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url(hub), { ca: hub.hub.tls.certPem, headers });
      const controls: Msg[] = [];
      const frames: Peer['frames'] = [];
      const docs = new Map<number, Y.Doc>();
      let closeResolve!: (code: number) => void;
      const closed = new Promise<number>((r) => { closeResolve = r; });
      const sendRaw = (data: Uint8Array | string): void => { if (ws.readyState === ws.OPEN) ws.send(data); };
      const sendSync = (channel: number, message: Uint8Array): void => sendRaw(encodeFrame(channel, COLLAB_FRAME_SYNC, message));
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (!isBinary) {
          const message = JSON.parse(data.toString('utf8')) as Msg;
          controls.push(message);
          everySeen.push(message);
          return;
        }
        const frame = decodeFrame(new Uint8Array(data));
        if (!frame) return;
        frames.push(frame);
        const doc = docs.get(frame.channel);
        if (!doc) return;
        const reply = encoding.createEncoder();
        syncProtocol.readSyncMessage(decoding.createDecoder(frame.payload), reply, doc, 'remote');
        if (encoding.length(reply) > 0) sendSync(frame.channel, encoding.toUint8Array(reply));
      });
      ws.on('close', (code) => closeResolve(code));
      ws.on('error', reject);
      ws.on('unexpected-response', (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
      ws.on('open', () => {
        const peer: Peer = {
          ws, controls, frames, docs, closed,
          send: (m) => sendRaw(typeof m === 'string' ? m : JSON.stringify(m)),
          sendSync,
          async next(predicate, ms = 3000) {
            const until = Date.now() + ms;
            while (Date.now() < until) {
              const found = controls.find(predicate);
              if (found) return found;
              await sleep(10);
            }
            throw new Error(`timed out; got ${JSON.stringify(controls)}`);
          },
          async open(channel, item, given, docId) {
            const from = controls.length;
            const doc = given ?? new Y.Doc();
            docs.set(channel, doc);
            doc.on('update', (update: Uint8Array, origin: unknown) => {
              if (origin === 'remote') return;
              const encoder = encoding.createEncoder();
              syncProtocol.writeUpdate(encoder, update);
              sendSync(channel, encoding.toUint8Array(encoder));
            });
            peer.send({ type: 'open', channel, item, ...(docId === undefined ? {} : { doc: docId }) });
            const answer = await peer.next((m) => (m.type === 'opened' || m.type === 'doc-error') && m.channel === channel && controls.indexOf(m) >= from);
            if (answer.type !== 'opened') { docs.delete(channel); return answer; }
            const step1 = encoding.createEncoder();
            syncProtocol.writeSyncStep1(step1, doc);
            sendSync(channel, encoding.toUint8Array(step1));
            // The Hub's step 1 and its answer to ours: the document is in sync with the Hub once both arrived.
            await waitUntil(() => frames.filter((f) => f.channel === channel).length >= 2);
            await sleep(20);
            return answer;
          },
          destroy() { for (const d of docs.values()) d.destroy(); ws.terminate(); },
        };
        resolve(peer);
      });
    });
  }

  async function welcomed(headers: Record<string, string>): Promise<{ peer: Peer; welcome: Msg }> {
    const peer = await connect(headers);
    peers.push(peer);
    peer.send(HELLO);
    return { peer, welcome: await peer.next((m) => m.type === 'welcome') };
  }

  const withClose = (peer: Peer, ms = 3000): Promise<number> => Promise.race([peer.closed, sleep(ms).then(() => -1)]);
  const textsOf = (doc: Y.Doc): string[] => extractFromDoc(doc).passages.map((p) => p.text);
  const ownerBearer = async (): Promise<string> => {
    const device = await enrolled(h, owner);
    return createSession(h.hub.hub.db, { ownerId: h.ownerId, kind: 'bearer', deviceId: device.device.deviceId, now: h.clock.t }).token;
  };

  it('refuses every upgrade that is not an owner session, a device token included, with a plain 401', async () => {
    expect(await refused({})).toBe(401);
    expect(await refused(bearerHeaders('nonsense'))).toBe(401);
    expect(await refused(bearerHeaders(`dob_${'A'.repeat(43)}`))).toBe(401);
    const cookie = `__Host-dude_session=${owner.cookie}`;
    expect(await refused({ cookie })).toBe(401);
    expect(await refused({ cookie, origin: 'https://evil.example' })).toBe(401);
    const device = await enrolled(h, owner);
    expect(await refused(bearerHeaders(device.token))).toBe(401); // a real, live device token: devices use the HTTP log
  });

  it('negotiates hello for an owner cookie and an owner bearer, and requires it first', async () => {
    const cookie = await welcomed(ownerHeaders());
    expect(cookie.welcome).toMatchObject({ type: 'welcome', protocolVersion: 3, sessionKind: 'owner-cookie' });
    expect(Value.Check(SaveSphereDocServerControl, cookie.welcome)).toBe(true);
    const bearer = await welcomed(bearerHeaders(await ownerBearer()));
    expect(bearer.welcome.sessionKind).toBe('owner-bearer');

    const old = await connect(ownerHeaders());
    peers.push(old);
    old.send({ type: 'hello', protocolVersion: 1, minHubProtocol: 1 });
    expect(await old.next((m) => m.type === 'error')).toEqual({ type: 'error', code: 'unsupported-protocol' });
    expect(await withClose(old)).toBe(REALTIME_CLOSE_CODES.unsupportedProtocol);

    const eager = await connect(ownerHeaders());
    peers.push(eager);
    eager.send({ type: 'open', channel: 1, item: 'x' });
    expect(await withClose(eager)).toBe(REALTIME_CLOSE_CODES.protocolError);

    const silent = await connect(ownerHeaders());
    peers.push(silent);
    expect(await withClose(silent)).toBe(REALTIME_CLOSE_CODES.protocolError);
  });

  it('closes on malformed, awareness, unknown-channel and oversized input with 4010', async () => {
    const bad = async (act: (p: Peer) => void): Promise<number> => {
      const { peer } = await welcomed(ownerHeaders());
      act(peer);
      return withClose(peer);
    };
    expect(await bad((p) => p.send('not json'))).toBe(4010);
    expect(await bad((p) => p.send({ type: 'open', channel: SAVESPHERE_DOC_MAX_CHANNELS + 1, item: 'x' }))).toBe(4010);
    expect(await bad((p) => p.send({ type: 'open', channel: 1, item: 'has space' }))).toBe(4010);
    expect(await bad((p) => p.send({ type: 'heartbeat', extra: 'x'.repeat(2000) }))).toBe(4010);
    expect(await bad((p) => p.ws.send(new Uint8Array([1, 2, 3])))).toBe(4010);
    expect(await bad((p) => p.sendSync(3, new Uint8Array([0, 0])))).toBe(4010);
    const id = note('n-malformed');
    expect(await bad((p) => { p.send({ type: 'open', channel: 1, item: id }); p.ws.send(encodeFrame(1, COLLAB_FRAME_AWARENESS, new Uint8Array([0]))); })).toBe(4010);
    expect(await bad((p) => { p.send({ type: 'open', channel: 1, item: id }); p.sendSync(1, new Uint8Array([9, 0])); })).toBe(4010);
    // A frame over the socket's cap closes with the protocol-error code (the transport's own cap is larger).
    expect(await bad((p) => p.sendSync(1, new Uint8Array(SAVESPHERE_DOC_MAX_FRAME_BYTES + 1)))).toBe(4010);
  });

  it('opens a note, hands the client the Hub state vector, and numbers and acknowledges the client edits', async () => {
    const id = note('n-edit');
    const { peer } = await welcomed(ownerHeaders());
    const doc = new Y.Doc();
    const opened = await peer.open(1, id, doc);
    expect(opened).toEqual({ type: 'opened', channel: 1, item: id, seq: 0 });
    expect(Value.Check(SaveSphereDocServerControl, opened)).toBe(true);
    const r = replica();
    const [update] = r.edit((frag) => { addParagraph(frag, 'b1', 'typed over the socket'); });
    Y.applyUpdate(doc, update!);
    // The handshake's own (empty) step 2 was acknowledged as a duplicate at seq 0: the Hub already had everything the client sent.
    expect(peer.controls.find((m) => m.type === 'ack')).toEqual({ type: 'ack', channel: 1, seq: 0, duplicate: true });
    const ack = await peer.next((m) => m.type === 'ack' && m.seq === 1);
    expect(ack).toEqual({ type: 'ack', channel: 1, seq: 1, duplicate: false });
    expect(textsOf(replica(store.getState(id).state).doc)).toEqual(['typed over the socket']);
    // The same change sent again is acknowledged as a duplicate with the same number.
    const again = encoding.createEncoder();
    syncProtocol.writeUpdate(again, update!);
    peer.sendSync(1, encoding.toUint8Array(again));
    expect(await peer.next((m) => m.type === 'ack' && m.duplicate === true && m.seq === 1)).toMatchObject({ channel: 1 });
    expect(store.pullUpdates(id, 0).updates).toHaveLength(1);
  });

  it('catches a replica up by state vector, both ways, on the live socket', async () => {
    const id = note('n-catchup');
    const seed = replica();
    store.applyUpdate(id, seed.edit((frag) => { addParagraph(frag, 'h1', 'on the hub 1'); })[0]!, 'd1');
    store.applyUpdate(id, seed.edit((frag) => { addParagraph(frag, 'h2', 'on the hub 2'); })[0]!, 'd1');
    // A replica that has the first Hub paragraph and an offline edit of its own.
    const stale = replica();
    Y.applyUpdate(stale.doc, store.pullUpdates(id, 0).updates[0]!.update);
    stale.edit((frag) => { addParagraph(frag, 'o1', 'typed offline'); });

    const { peer } = await welcomed(ownerHeaders());
    expect((await peer.open(1, id, stale.doc)).seq).toBe(2);
    await waitUntil(() => textsOf(stale.doc).length === 3);
    expect(textsOf(stale.doc).sort()).toEqual(['on the hub 1', 'on the hub 2', 'typed offline']);
    await waitUntil(() => textsOf(replica(store.getState(id).state).doc).length === 3);
    expect(textsOf(replica(store.getState(id).state).doc).sort()).toEqual(['on the hub 1', 'on the hub 2', 'typed offline']);
  });

  it('broadcasts an update to the other sockets of the item, not back to its writer, and an HTTP-path write reaches everyone', async () => {
    const id = note('n-room');
    const other = note('n-other');
    const a = (await welcomed(ownerHeaders())).peer;
    const b = (await welcomed(bearerHeaders(await ownerBearer()))).peer;
    const c = (await welcomed(ownerHeaders())).peer;
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const docC = new Y.Doc();
    await a.open(1, id, docA);
    await b.open(2, id, docB);
    await c.open(1, other, docC); // another item: never sees this one
    const framesBefore = a.frames.length;
    const r = replica();
    Y.applyUpdate(docA, r.edit((frag) => { addParagraph(frag, 'a1', 'from A'); })[0]!);
    await waitUntil(() => textsOf(docB).length === 1);
    expect(textsOf(docB)).toEqual(['from A']);
    await sleep(60);
    expect(a.frames.length).toBe(framesBefore); // no echo to the writer
    expect(textsOf(docC)).toEqual([]);

    store.applyUpdate(id, r.edit((frag) => { addParagraph(frag, 'h1', 'from the HTTP path'); })[0]!, 'device-1');
    await waitUntil(() => textsOf(docA).length === 2 && textsOf(docB).length === 2);
    expect(textsOf(docA).sort()).toEqual(['from A', 'from the HTTP path']);
    expect(h.hub.app.saveSphereDocSockets.subscriberCount(id)).toBe(2);
  });

  it('opens another document of an item by doc_id (PD-218): its own room, its own numbering, and the plain form stays the note body', async () => {
    const canvas = note('cv-1', 'canvas');
    const docId = `canvas:${canvas}`;
    const a = (await welcomed(ownerHeaders())).peer;
    const b = (await welcomed(bearerHeaders(await ownerBearer()))).peer;
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const opened = await a.open(1, canvas, docA, docId);
    expect(opened).toEqual({ type: 'opened', channel: 1, item: canvas, doc: docId, seq: 0 });
    expect(Value.Check(SaveSphereDocServerControl, opened)).toBe(true);
    await b.open(1, canvas, docB, docId);
    docA.getMap('elements').set('e1', 'rect');
    await a.next((m) => m.type === 'ack' && m.seq === 1 && m.duplicate === false);
    await waitUntil(() => docB.getMap('elements').has('e1'));
    expect(docB.getMap('elements').get('e1')).toBe('rect');
    expect(store.getState({ itemId: canvas, docId })).toMatchObject({ kind: 'canvas', seq: 1 });
    expect(h.hub.app.saveSphereDocSockets.subscriberCount(canvas)).toBe(2);
    // The same item without a doc is the note body, which a canvas does not have; a doc_id of another item is not found.
    expect(await a.open(2, canvas)).toMatchObject({ type: 'doc-error', channel: 2, code: 'unsupported-type' });
    const other = note('n-plain');
    expect(await a.open(3, other, undefined, docId)).toMatchObject({ type: 'doc-error', channel: 3, code: 'not-found' });
    // A note body opens once per connection, whether or not the doc_id is spelled out.
    expect(await a.open(4, other)).toMatchObject({ type: 'opened', channel: 4, item: other, seq: 0 });
    expect((await a.open(5, other, undefined, `note-body:${other}`))).toMatchObject({ type: 'doc-error', channel: 5, code: 'limit' }); // the same document twice
  });

  it('answers an update over the ceilings with a typed error, keeps the channel open and stores nothing', async () => {
    const id = note('n-ceilings');
    const { peer } = await welcomed(ownerHeaders());
    const doc = new Y.Doc();
    await peer.open(1, id, doc);

    // One byte over 256 KiB: refused by size before it is read.
    const huge = encoding.createEncoder();
    syncProtocol.writeUpdate(huge, new Uint8Array(DOC_UPDATE_CEILING_BYTES + 1));
    peer.sendSync(1, encoding.toUint8Array(huge));
    expect(await peer.next((m) => m.type === 'doc-error' && m.code === 'update-too-large')).toMatchObject({ channel: 1 });

    // A valid change that would take the merged note past the state ceiling (lowered to 6000 bytes for this Hub).
    const r = replica();
    Y.applyUpdate(doc, r.edit((frag) => { addParagraph(frag, 'b1', 'x'.repeat(STATE_LIMIT + 100)); })[0]!);
    expect(await peer.next((m) => m.type === 'doc-error' && m.code === 'doc-too-large')).toMatchObject({ channel: 1 });
    expect(store.pullUpdates(id, 0).updates).toEqual([]);

    // The channel survived: a small change is acknowledged as the first update.
    const small = replica();
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, small.edit((frag) => { addParagraph(frag, 'b2', 'small'); })[0]!);
    const message = encoding.createEncoder();
    syncProtocol.writeUpdate(message, Y.encodeStateAsUpdate(fresh));
    peer.sendSync(1, encoding.toUint8Array(message));
    expect(await peer.next((m) => m.type === 'ack' && m.seq === 1)).toMatchObject({ channel: 1, duplicate: false });
    expect(everySeen.filter((m) => m.type === 'doc-error').every((m) => SAVESPHERE_DOC_ERROR_CODES.includes(m.code))).toBe(true);

    const refusals = listAudit(h.hub.hub.db).filter((r2) => r2.event === 'savesphere.doc-refused');
    expect(refusals.map((r2) => r2.detail)).toEqual(expect.arrayContaining([
      { itemId: id, reason: 'update-too-large', bytes: DOC_UPDATE_CEILING_BYTES + 1, limit: DOC_UPDATE_CEILING_BYTES },
      expect.objectContaining({ itemId: id, reason: 'doc-too-large', limit: STATE_LIMIT }),
    ]));
    expect(JSON.stringify(refusals)).not.toContain('xxxxx');
  });

  it('answers open errors per channel: an unknown item, a file item, a repeated item, a taken channel and too many channels', async () => {
    const id = note('n-open');
    const file = note('n-file', 'file');
    const { peer } = await welcomed(ownerHeaders());
    expect(await peer.open(1, 'no-such-item')).toMatchObject({ type: 'doc-error', channel: 1, code: 'not-found' });
    expect(await peer.open(1, file)).toMatchObject({ type: 'doc-error', channel: 1, code: 'unsupported-type' });
    expect((await peer.open(1, id)).type).toBe('opened');
    expect(await peer.open(2, id)).toMatchObject({ type: 'doc-error', channel: 2, code: 'limit' }); // the item is already open here
    expect(await peer.open(1, note('n-open-2'))).toMatchObject({ type: 'doc-error', channel: 1, code: 'limit' }); // the channel is taken
    for (let channel = 2; channel <= SAVESPHERE_DOC_MAX_CHANNELS; channel += 1) expect((await peer.open(channel, note(`n-many-${channel}`))).type).toBe('opened');
    // Closing frees a channel.
    peer.send({ type: 'close', channel: 8 });
    await waitUntil(() => h.hub.app.saveSphereDocSockets.subscriberCount('n-many-8') === 0);
    expect((await peer.open(8, note('n-many-again'))).type).toBe('opened');
    expect(everySeen.every((m) => Value.Check(SaveSphereDocServerControl, m))).toBe(true);
  });

  it('tells the editors of an item that it is gone when it is purged, and ignores their late frames', async () => {
    const id = note('n-purged');
    const { peer } = await welcomed(ownerHeaders());
    const doc = new Y.Doc();
    await peer.open(1, id, doc);
    h.hub.app.saveSphereDocSockets.endItem(id);
    expect(await peer.next((m) => m.type === 'doc-error' && m.code === 'not-found')).toMatchObject({ channel: 1 });
    expect(h.hub.app.saveSphereDocSockets.subscriberCount(id)).toBe(0);
    Y.applyUpdate(doc, replica().edit((frag) => { addParagraph(frag, 'b1', 'late'); })[0]!);
    await sleep(80);
    expect(peer.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a connection that exceeds the frame rate', async () => {
    const limited = await startAuthHub({ saveSphereDocs: { store, socket: { rateLimit: { max: 5, windowMs: 10_000, maxBytes: 8 * 1024 * 1024 } } } });
    try {
      const signed = await limited.signIn();
      const peer = await connect({ cookie: `__Host-dude_session=${signed.cookie}`, origin: `https://127.0.0.1:${limited.hub.port}` }, limited);
      peers.push(peer);
      peer.send(HELLO);
      for (let i = 0; i < 8; i += 1) peer.send({ type: 'heartbeat' });
      expect(await withClose(peer)).toBe(REALTIME_CLOSE_CODES.rateLimited);
    } finally {
      await limited.close();
    }
  });

  it('closes a connection that exceeds the inbound byte budget', async () => {
    const limited = await startAuthHub({ saveSphereDocs: { store, socket: { rateLimit: { max: 100, windowMs: 10_000, maxBytes: 64 * 1024 } } } });
    try {
      const signed = await limited.signIn();
      const peer = await connect({ cookie: `__Host-dude_session=${signed.cookie}`, origin: `https://127.0.0.1:${limited.hub.port}` }, limited);
      peers.push(peer);
      peer.send(HELLO);
      await peer.next((m) => m.type === 'welcome');
      peer.send({ type: 'open', channel: 1, item: note('n-bytes') });
      await peer.next((m) => m.type === 'opened');
      for (let i = 0; i < 3; i += 1) {
        const big = encoding.createEncoder();
        syncProtocol.writeUpdate(big, new Uint8Array(30 * 1024));
        peer.sendSync(1, encoding.toUint8Array(big));
      }
      expect(await withClose(peer)).toBe(REALTIME_CLOSE_CODES.rateLimited);
    } finally {
      await limited.close();
    }
  });

  it('answers unavailable to every open when SaveSphere storage is not set up', async () => {
    const bare = await startAuthHub();
    try {
      const signed = await bare.signIn();
      const peer = await connect({ cookie: `__Host-dude_session=${signed.cookie}`, origin: `https://127.0.0.1:${bare.hub.port}` }, bare);
      peers.push(peer);
      peer.send(HELLO);
      await peer.next((m) => m.type === 'welcome');
      peer.send({ type: 'open', channel: 1, item: 'anything' });
      expect(await peer.next((m) => m.type === 'doc-error')).toMatchObject({ channel: 1, code: 'unavailable' });
    } finally {
      await bare.close();
    }
  });

  it('closes with 4003 when the session behind the socket signs out', async () => {
    const second = await h.signIn();
    const { peer } = await welcomed(ownerHeaders(second));
    expect((await h.call('POST', '/auth/sign-out', { cookie: second.cookie, csrf: second.csrf })).status).toBe(200);
    expect(await withClose(peer)).toBe(REALTIME_CLOSE_CODES.revoked);
  });
});
