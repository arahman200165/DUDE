import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalBlobStore } from '../blobs/local-blob-store.js';
import { ensureLayout } from '../config/data-dir.js';
import { openSaveSphereDb } from '../savesphere-db/open.js';
import { createDiskGuard } from '../uploads/disk-guard.js';
import { createUploadService } from '../uploads/upload-service.js';
import type { UploadPrincipal } from '../uploads/upload-service.js';
import { createNotesServices } from './index.js';

export const OWNER_PRINCIPAL: UploadPrincipal = { kind: 'owner', id: 'owner-1' };
export const OTHER_PRINCIPAL: UploadPrincipal = { kind: 'owner', id: 'owner-2' };

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Spec fixture for attachments: a real `savesphere.db`, the notes-core services, a real blob store and the real upload service over them (so an upload is
 * completed the way a client completes it, not seeded with SQL), and a controllable clock. Bytes must fit one chunk (a spec never needs more).
 */
export function openAttachmentsFixture(start = '2026-10-31T00:00:00.000Z') {
  const paths = ensureLayout(mkdtempSync(path.join(os.tmpdir(), 'ss-attach-')));
  const opened = openSaveSphereDb(paths);
  if (opened.status !== 'ready') throw new Error('expected ready');
  let clock = Date.parse(start);
  const now = (): number => clock;
  const db = opened.store.db;
  const services = createNotesServices({ db, now });
  const blobs = createLocalBlobStore(paths);
  const uploads = createUploadService({ db, paths, blobs, now, guard: createDiskGuard({ probe: () => ({ freeBytes: 2 ** 40, totalBytes: 2 ** 41 }) }) });

  /** Starts an upload and, unless `complete: false`, sends its one chunk and completes it. Returns the upload id. */
  async function upload(
    bytes: Uint8Array, meta: { name?: string; mime?: string; principal?: UploadPrincipal; complete?: boolean } = {},
  ): Promise<string> {
    const principal = meta.principal ?? OWNER_PRINCIPAL;
    const created = uploads.create(principal, { size: bytes.byteLength, ...(meta.name === undefined ? {} : { name: meta.name }), ...(meta.mime === undefined ? {} : { mime: meta.mime }) });
    if (!created.ok) throw new Error(`upload create refused: ${created.message}`);
    const id = created.value.uploadId;
    if (meta.complete === false) return id;
    const sent = await uploads.putChunk(principal, id, 0, (async function* () { yield bytes; })(), { contentLength: bytes.byteLength, claimedSha256: sha256Of(bytes) });
    if (!sent.ok) throw new Error(`upload chunk refused: ${sent.message}`);
    const done = await uploads.complete(principal, id);
    if (!done.ok) throw new Error(`upload complete refused: ${done.message}`);
    return id;
  }

  return {
    db,
    ...services,
    blobs,
    uploads,
    upload,
    paths,
    close: () => opened.store.close(),
    now,
    advance: (ms = 1000) => { clock += ms; },
    /** The audit rows appended so far, oldest first. */
    outbox: () => db.prepare('SELECT event, actor_kind, actor_id, payload_json FROM audit_outbox WHERE event LIKE \'savesphere.%\' ORDER BY id').all() as unknown as { event: string; actor_kind: string; actor_id: string | null; payload_json: string }[],
    rows: <T = Record<string, unknown>>(sql: string, ...params: Array<string | number>): T[] => db.prepare(sql).all(...params) as unknown as T[],
  };
}
