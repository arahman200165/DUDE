import { createHash } from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import { createHubClient } from '@dude-devtools/api-client';
import type { HubClient, HubRequest, HubResponse, HubTransport } from '@dude-devtools/api-client';
import { addParagraph, addWikilink, replica } from '../docs/doc-test-helpers.js';
import { startUploadHub } from '../../server/uploads-test-helpers.js';
import type { StartUploadHubOptions, UploadHub } from '../../server/uploads-test-helpers.js';
import type { SaveSphereActor } from '../context.js';
import type { VaultCaller } from '../vault/vault-types.js';
import type { ExportService } from './export-service.js';

/**
 * Spec fixture for the complete export (Milestone 885): a real Hub over a real `savesphere.db` and blob store holding a small but awkward library. Notes with Yjs
 * bodies (a block id and a wikilink), a nested collection with a hostile name, tags, two notes whose titles collide, a note titled like a reserved device name, a
 * trashed note, a File item, live and trashed attachments, one original shared by two attachments, and a typed link. `exports` has a cheap key derivation.
 */
export const OWNER_ACTOR: SaveSphereActor = { kind: 'owner', id: 'owner-1' };
export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Deterministic non-text bytes with every byte value in them, so a gzip or tar bug that treats the payload as text shows up. */
export function binaryBytes(size: number, seed = 7): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i += 1) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = (x >>> 16) & 0xff; }
  return out;
}

export interface ExportLibrary {
  hub: UploadHub;
  exports: ExportService;
  dir: string;
  ids: { roadmap: string; ideas: string; sameA: string; sameB: string; reserved: string; trashed: string; file: string; projects: string; nested: string };
  /** The bytes of each stored original, by name. */
  originals: Map<string, Uint8Array>;
  vaultItems: number;
}

async function attach(hub: UploadHub, itemId: string, name: string, bytes: Uint8Array, mime: string): Promise<string> {
  const created = await hub.create({ size: bytes.length, chunkSize: 1024 * 1024, name, mime });
  const uploadId = created.json.uploadId as string;
  if ((await hub.put(uploadId, 0, bytes)).status !== 200) throw new Error('chunk refused');
  if ((await hub.complete(uploadId)).status !== 200) throw new Error('complete refused');
  const res = await hub.call('POST', `/savesphere/items/${itemId}/attachments`, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, body: { uploadId } });
  if (res.status !== 201) throw new Error(`attach refused: ${res.status} ${res.raw.body}`);
  return res.json.id as string;
}

export interface LibraryOptions {
  exports?: StartUploadHubOptions['exports'];
  /** Also create the vault with this many items (unlocked at the end). */
  vaultItems?: number;
}

export async function openExportLibrary(options: LibraryOptions = {}): Promise<ExportLibrary> {
  const hub = await startUploadHub({
    saveSphere: true,
    rateLimit: { flood: { perMinute: 6_000_000, burst: 1_000_000 }, read: { perMinute: 6_000_000, burst: 1_000_000 } },
    ...(options.exports === undefined ? {} : { exports: options.exports }),
  });
  const ss = hub.ss!;
  const { items, collections, tags, links } = ss.notes;
  const projects = collections.create({ name: 'Projects' }, OWNER_ACTOR);
  const nested = collections.create({ name: '../Alpha: plan?', parentId: projects.id }, OWNER_ACTOR);

  const roadmap = items.create({ type: 'note', title: 'Roadmap', tags: ['work', 'Ideas'], collectionIds: [nested.id], pinned: true }, OWNER_ACTOR);
  const ideas = items.create({ type: 'note', title: 'Ideas: a/b? "quoted" *star*', tags: ['ideas'] }, OWNER_ACTOR);
  const sameA = items.create({ type: 'note', title: 'Same' }, OWNER_ACTOR);
  const sameB = items.create({ type: 'note', title: 'same' }, OWNER_ACTOR);
  const reserved = items.create({ type: 'note', title: 'CON' }, OWNER_ACTOR);
  const trashed = items.create({ type: 'note', title: 'Old news', tags: ['work'] }, OWNER_ACTOR);

  const body = (itemId: string, run: (fragment: Parameters<Parameters<ReturnType<typeof replica>['edit']>[0]>[0]) => void): void => {
    const r = replica();
    for (const update of r.edit(run)) ss.docs.applyUpdate(itemId, update, null);
  };
  body(roadmap.id, (f) => {
    addParagraph(f, 'blk-plan', 'Plan the next release');
    const p = addParagraph(f, 'blk-see', 'See ');
    addWikilink(p, ideas.id, 'the ideas');
  });
  body(ideas.id, (f) => { addParagraph(f, 'blk-idea', '# not a heading, 1. not a list, *not emphasis* and <b>html</b>'); });
  body(sameA.id, (f) => { addParagraph(f, 'blk-a', 'first'); });
  body(sameB.id, (f) => { addParagraph(f, 'blk-b', 'second'); });
  body(trashed.id, (f) => { addParagraph(f, 'blk-old', 'gone but kept'); });

  links.create({ fromItemId: roadmap.id, toItemId: sameA.id, kind: 'related', label: 'see also' });

  const originals = new Map<string, Uint8Array>();
  const diagram = binaryBytes(300_000);
  originals.set('diagram.png', diagram);
  await attach(hub, roadmap.id, 'diagram.png', diagram, 'image/png');
  await attach(hub, sameA.id, 'diagram.png', diagram, 'image/png'); // the same bytes: one original in the package
  const notes = text('plain attachment, then trashed');
  originals.set('notes.txt', notes);
  const trashedAttachment = await attach(hub, roadmap.id, 'notes.txt', notes, 'text/plain');
  ss.notes.attachments.trash(roadmap.id, trashedAttachment, OWNER_ACTOR);

  const fileBytes = binaryBytes(5000, 99);
  originals.set('report.pdf', fileBytes);
  const created = await hub.create({ size: fileBytes.length, chunkSize: 1024 * 1024, name: 'report.pdf', mime: 'application/pdf' });
  const uploadId = created.json.uploadId as string;
  await hub.put(uploadId, 0, fileBytes);
  await hub.complete(uploadId);
  const file = ss.notes.attachments.createFileItem({ file: { uploadId }, title: 'Report' }, OWNER_ACTOR, { kind: 'owner', id: hub.ownerId });

  items.trash(trashed.id, OWNER_ACTOR);

  let vaultItems = 0;
  if ((options.vaultItems ?? 0) > 0) {
    const V = '/savesphere/vault';
    const as = (method: string, route: string, payload?: unknown) => hub.call(method, route, { cookie: hub.owner.cookie, csrf: hub.owner.csrf, ...(payload === undefined ? {} : { body: payload }) });
    if ((await as('POST', `${V}/create`, {})).status !== 200) throw new Error('vault create refused');
    for (let i = 0; i < options.vaultItems!; i += 1) {
      const res = await as('POST', `${V}/items`, { type: 'credential', title: `Vault item ${i}`, fields: { password: `VAULT-SECRET-MARKER-${i}` } });
      if (res.status !== 201 && res.status !== 200) throw new Error(`vault item refused: ${res.status}`);
      vaultItems += 1;
    }
  }

  return {
    hub, exports: ss.exports!, dir: path.join(hub.hub.paths.storageDir, 'exports'), originals, vaultItems,
    ids: { roadmap: roadmap.id, ideas: ideas.id, sameA: sameA.id, sameB: sameB.id, reserved: reserved.id, trashed: trashed.id, file: file.item.id, projects: projects.id, nested: nested.id },
  };
}

/** A vault caller for the service-level specs: the owner, with a step-up proof unless `steppedUp` is false. */
export const callerOf = (lib: ExportLibrary, steppedUp = true): VaultCaller =>
  steppedUp ? { actor: OWNER_ACTOR, stepUp: { kind: 'step-up', bindingId: 'session-1', verifiedAt: lib.hub.clock.t } } : { actor: OWNER_ACTOR };

/** A typed client over the owner's cookie session whose transport returns raw bytes for `responseType: 'bytes'` (the download) and parses JSON otherwise. */
export function ownerClient(hub: UploadHub): HubClient {
  const transport: HubTransport = {
    request: (req: HubRequest): Promise<HubResponse> => new Promise((resolve, reject) => {
      const headers: Record<string, string> = { origin: `https://localhost:${hub.hub.port}`, host: `localhost:${hub.hub.port}`, cookie: `__Host-dude_session=${hub.owner.cookie}`, ...req.headers };
      if (req.method !== 'GET') headers['x-dude-csrf'] = hub.owner.csrf;
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      if (payload !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
      const r = https.request({ host: '127.0.0.1', port: hub.hub.port, path: req.path, method: req.method, ca: hub.hub.tls.certPem, headers, servername: 'localhost' }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          const body = Buffer.concat(parts);
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') flat[k] = v;
          const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300;
          resolve({ status: res.statusCode ?? 0, headers: flat, body: req.responseType === 'bytes' && ok ? new Uint8Array(body) : body.length === 0 ? undefined : (JSON.parse(body.toString('utf8')) as unknown) });
        });
      });
      r.on('error', reject);
      r.end(payload);
    }),
  };
  return createHubClient(transport, { clientProtocol: 3, minHubProtocol: 1 });
}
